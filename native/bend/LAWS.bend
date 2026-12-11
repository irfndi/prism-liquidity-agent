import Base
import kernels.bend as K

# LAWS: strategy invariants. Human-owned: do not edit without strategy review.
# Units are fixed-point hundredths (1.00 = 100n); see kernels.bend header.

# 1. Evolved min_fee_il_ratio stays in [0.3, 3.0] — band closure at
# representative points incl. the 2026-09 runaway (1.2 -> 13.92).
law band_runaway:
  {K.clamp_thr(1392n, 30n, 300n) == 300n : Nat}

law band_cap_twenty:
  {K.clamp_thr(2000n, 30n, 300n) == 300n : Nat}

law band_floor:
  {K.clamp_thr(5n, 30n, 300n) == 30n : Nat}

law band_passthrough:
  {K.clamp_thr(120n, 30n, 300n) == 120n : Nat}

# Full evolve leg: one round nudges at most +20% (1.20 -> 1.44 toward a
# 13.92 lift target); at the ceiling the same lift pins to 3.00, and a
# downward lift from the floor pins to 0.30.
law evolve_single_nudge:
  {K.evolve_thr(120n, True{}, 1060n, 100n, 20n, 100n, 30n, 300n) == 144n : Nat}

law evolve_ceiling_pins:
  {K.evolve_thr(280n, True{}, 1060n, 100n, 20n, 100n, 30n, 300n) == 300n : Nat}

law evolve_floor_pins:
  {K.evolve_thr(30n, False{}, 50n, 100n, 20n, 100n, 30n, 300n) == 30n : Nat}
# 2. Modeled fee/IL never forces EXIT nor blocks ENTER alone: with a low
# ratio (0.10 < 1.20 floor) the ENTER block equals protection-AND-known, so
# unknown (modeled) input can never block; a high ratio (5.00) never blocks.
law modeled_never_blocks_enter:
  for a: Bool
  for k: Bool
  {K.enter_blocked(a, k, 10n, 120n) == Bool.and(a, k) : Bool}

law high_ratio_never_blocks:
  for a: Bool
  for k: Bool
  {K.enter_blocked(a, k, 500n, 120n) == False{} : Bool}

law modeled_never_forces_exit:
  for k: Bool
  for m: Bool
  {K.fee_exit_fires(k, m, 10n) == Bool.and(k, m) : Bool}

# 3. EXIT capital path needs no confidence: any confidence value exits.
law capital_exit_free:
  for c: Nat
  {K.capital_exit(True{}, c) == True{} : Bool}

law capital_exit_quiet:
  for c: Nat
  {K.capital_exit(False{}, c) == False{} : Bool}

# 4. Paper accrual only when statsSource == datapi: non-datapi never accrues;
# datapi accrues exactly for paper positions without an on-chain pubkey.
law accrual_datapi_only:
  for p: Bool
  for o: Bool
  {K.accrual_allowed(p, o, False{}) == False{} : Bool}

law accrual_paper_no_pubkey:
  for p: Bool
  for o: Bool
  {K.accrual_allowed(p, o, True{}) == Bool.and(p, Bool.not(o)) : Bool}

# Drift floor: strict below-floor only (at-floor passes); runner/launch
# exemption lives at the call site, encoded here as exemption flags that
# always pass. Drift is (negative?, magnitude); floor magnitude 8 bins.
law drift_strict_floor:
  for m: Nat
  {K.drift_rejects(True{}, m, 8n) == Nat.is_lt(8n, m) : Bool}

law drift_uphill_passes:
  for m: Nat
  {K.drift_rejects(False{}, m, 8n) == False{} : Bool}

# 5. TA-exhaustion confluence (strategy review: TA file landed + parity
# green): overbought RSI fires with either confirm; without RSI nothing
# fires; RSI alone (cold start, confirms unavailable) never fires.
law ta_overbought_fires:
  for b: Bool
  for m: Bool
  {K.ta_exhausted(True{}, b, m) == Bool.or(b, m) : Bool}

law ta_single_signal_quiet:
  for b: Bool
  for m: Bool
  {K.ta_exhausted(False{}, b, m) == False{} : Bool}

law ta_cold_start_quiet:
  {K.ta_exhausted(True{}, False{}, False{}) == False{} : Bool}

# 5b. Bear-lane TA ENTER damper (ta-signals.ts isTaEnterBlocked twin; the
# TS truth-table vectors live in bench/ta-signals.test.ts): disabled or
# unknown never blocks; a known extended top or broken support blocks.
law ta_gate_disabled_quiet:
  for k: Bool
  for e: Bool
  for b: Bool
  {K.ta_enter_blocked(False{}, k, e, b) == False{} : Bool}

law ta_gate_unknown_quiet:
  for e: Bool
  for b: Bool
  {K.ta_enter_blocked(True{}, False{}, e, b) == False{} : Bool}

law ta_gate_top_blocks:
  for b: Bool
  {K.ta_enter_blocked(True{}, True{}, True{}, b) == True{} : Bool}

law ta_gate_broken_blocks:
  for e: Bool
  {K.ta_enter_blocked(True{}, True{}, e, True{}) == True{} : Bool}

law ta_gate_calm_allows:
  {K.ta_enter_blocked(True{}, True{}, False{}, False{}) == False{} : Bool}

# 5. PnL accounting: realized PnL must be a difference of LIKE-MEASURED cash.
# The exit measures the whole wallet delta (deposit + rent refund + fees); the
# entry must therefore subtract everything it spent beyond the deposit, or
# refunded rent is booked as revenue. Representative point is the live
# 2026-11-20 shape: $19.88 deposit, $3.00 rent+wrap gap, $22.88 measured back.

# A dead-flat round trip books ZERO once the entry overhead is subtracted.
law flat_round_trip_no_gain:
  {K.realized_gain_c(2288n, 300n, 0n, 0n, 1988n) == 0n : Nat}

law flat_round_trip_no_loss:
  {K.realized_loss_c(2288n, 300n, 0n, 0n, 1988n) == 0n : Nat}

# The regression, pinned: WITHOUT the subtraction the same flat round trip
# books the rent as profit (+$3.00 on $19.88 = +15.1%).
law rent_booked_as_profit_without_overhead:
  {K.realized_gain_c(2288n, 0n, 0n, 0n, 1988n) == 300n : Nat}

# Overhead is never a credit: subtracting it can only lower the value.
law overhead_never_credits:
  {K.net_withdrawn(2288n, 300n) == 1988n : Nat}

law overhead_above_withdrawal_floors:
  {K.net_withdrawn(200n, 300n) == 0n : Nat}

# Genuine outcomes survive the correction.
law real_loss_still_loss:
  {K.realized_loss_c(1800n, 300n, 0n, 0n, 1988n) == 488n : Nat}

law real_loss_not_a_gain:
  {K.realized_gain_c(1800n, 300n, 0n, 0n, 1988n) == 0n : Nat}

law real_gain_survives:
  {K.realized_gain_c(2500n, 300n, 0n, 0n, 1988n) == 212n : Nat}

law prior_fees_credit:
  {K.realized_gain_c(2288n, 300n, 500n, 0n, 1988n) == 500n : Nat}

# Close-cost leg: a flat round trip nets exactly −close_costs (never zero —
# costs are never silent-zero in the net identity).
law close_costs_on_flat_trip_are_loss:
  {K.realized_net_loss_c(2288n, 300n, 25n, 0n, 0n, 1988n) == 25n : Nat}

law close_costs_on_flat_trip_no_gain:
  {K.realized_net_gain_c(2288n, 300n, 25n, 0n, 0n, 1988n) == 0n : Nat}

# Close costs reduce a real gain dollar-for-dollar (212 − 25 = 187).
law close_costs_reduce_gain:
  {K.realized_net_gain_c(2500n, 300n, 25n, 0n, 0n, 1988n) == 187n : Nat}

# Prior fees cover close costs before touching principal (500 − 25 = 475).
law fees_cover_close_costs:
  {K.realized_net_gain_c(2288n, 300n, 25n, 500n, 0n, 1988n) == 475n : Nat}

# Saturation: overhead + close costs above the withdrawal still debit in
# full (TS float semantics, no intermediate floor): loss = 300+50+1988−200.
law close_costs_saturate_at_zero:
  {K.realized_net_gain_c(200n, 300n, 50n, 0n, 0n, 1988n) == 0n : Nat}

law close_costs_saturation_loss_counts_all_debits:
  {K.realized_net_loss_c(200n, 300n, 50n, 0n, 0n, 1988n) == 2138n : Nat}

# 6. Halt arming: strict-below only, and never on a non-loss.
law halt_arms_on_real_loss:
  {K.halt_armed(True{}, 488n, 350n) == True{} : Bool}

law halt_quiet_at_threshold:
  {K.halt_armed(True{}, 350n, 350n) == False{} : Bool}

law halt_quiet_on_profit:
  for m: Nat
  {K.halt_armed(False{}, m, 350n) == False{} : Bool}

# 7. Break-even hold: the arithmetic that decides whether a size/hold pair can
# pay for its own round trip at all.
law break_even_30bps_at_71pct:
  {K.break_even_days(30n, 7100n) == 1n : Nat}

law break_even_60bps_at_71pct:
  {K.break_even_days(60n, 7100n) == 3n : Nat}

law break_even_60bps_at_450pct:
  {K.break_even_days(60n, 45000n) == 0n : Nat}

law break_even_hotter_pool_not_longer:
  {Nat.is_le(K.break_even_days(60n, 45000n), K.break_even_days(60n, 7100n)) == True{} : Bool}

# 8. Entry overhead is the cash gap, saturating at zero.
law entry_overhead_is_the_gap:
  {K.entry_overhead_c(3171n, 2749n) == 422n : Nat}

law entry_overhead_never_negative:
  {K.entry_overhead_c(2000n, 2749n) == 0n : Nat}

# 9. TA-exhaustion projected P&L (#237): the reasoning label and the opt-in
# P&L gate must agree with the settlement-identical projection. Units are US
# cents; a projected net is a (gain, loss) pair, exactly one non-zero.
#
# Inclusion: prior paper rebalance costs and live pending fees/rewards move the
# sign.
law ta_rebalance_absent_is_gain:
  {K.ta_gain_c(1011n, 0n, 0n, 0n, 0n, 1000n, 0n, 10n) == 1n : Nat}

law ta_rebalance_cost_flips_to_loss:
  {K.ta_loss_c(1011n, 0n, 0n, 0n, 0n, 1000n, 2n, 10n) == 1n : Nat}

law ta_pending_fees_flip_to_gain:
  {K.ta_gain_c(980n, 0n, 0n, 30n, 0n, 1000n, 0n, 5n) == 5n : Nat}

law ta_pending_rewards_flip_to_gain:
  {K.ta_gain_c(980n, 0n, 0n, 0n, 30n, 1000n, 0n, 5n) == 5n : Nat}

law ta_without_pending_is_loss:
  {K.ta_loss_c(980n, 0n, 0n, 0n, 0n, 1000n, 0n, 5n) == 25n : Nat}

law ta_claimed_fees_and_rewards_credit:
  {K.ta_gain_c(1000n, 10n, 2n, 0n, 0n, 1000n, 0n, 0n) == 12n : Nat}

law ta_flat_net_is_no_loss:
  {K.ta_loss_c(1000n, 0n, 0n, 0n, 0n, 1000n, 0n, 0n) == 0n : Nat}

# Label honesty: a loss is never labeled profit (known or unknown); break-even
# is profit (net >= 0); unknown provenance is unknown, never a sign.
law ta_loss_label_never_profit:
  for k: Bool
  {Nat.is_lt(K.ta_label(25n, k), 2n) == True{} : Bool}

law ta_label_loss_is_losing:
  {K.ta_label(25n, True{}) == 1n : Nat}

law ta_label_zero_loss_is_profit:
  {K.ta_label(0n, True{}) == 2n : Nat}

law ta_label_unknown_is_unknown:
  {K.ta_label(25n, False{}) == 0n : Nat}

# Provenance: either unknown input makes the projection unknown.
law ta_known_requires_mark:
  {K.ta_known(False{}, True{}, True{}, True{}) == False{} : Bool}

law ta_known_requires_pending:
  {K.ta_known(True{}, False{}, True{}, True{}) == False{} : Bool}

law ta_known_requires_overhead:
  {K.ta_known(True{}, True{}, False{}, True{}) == False{} : Bool}

law ta_known_requires_net_amounts:
  {K.ta_known(True{}, True{}, True{}, False{}) == False{} : Bool}

law ta_known_when_all_present:
  {K.ta_known(True{}, True{}, True{}, True{}) == True{} : Bool}

# Non-negative requires known AND zero loss.
law ta_nonnegative_zero_loss:
  {K.ta_nonnegative(True{}, 0n) == True{} : Bool}

law ta_loss_is_never_nonnegative:
  for k: Bool
  {K.ta_nonnegative(k, 25n) == False{} : Bool}

# P&L gate: off is unconditional; on passes nonnegative OR a measured
# ratio at/above the floor. Unknown ratios can never satisfy the OR.
law ta_gate_off_never_blocks:
  for r: Bool
  {K.ta_pnl_gate(False{}, False{}, r, 2000n, 120n) == True{} : Bool}

law ta_gate_nonnegative_passes_without_ratio:
  {K.ta_pnl_gate(True{}, True{}, False{}, 0n, 120n) == True{} : Bool}

law ta_gate_loss_ratio_at_floor_passes:
  {K.ta_pnl_gate(True{}, False{}, True{}, 120n, 120n) == True{} : Bool}

law ta_gate_loss_ratio_below_floor_fails:
  {K.ta_pnl_gate(True{}, False{}, True{}, 119n, 120n) == False{} : Bool}

law ta_gate_unknown_ratio_equals_nonnegative:
  for n: Bool
  {K.ta_pnl_gate(True{}, n, False{}, 2000n, 120n) == n : Bool}

# Hold floor: at-floor passes, below-floor blocks, disabled passes.
law ta_hold_disabled_passes:
  {K.ta_hold_ok(0n, 0n) == True{} : Bool}

law ta_hold_at_floor_passes:
  {K.ta_hold_ok(3500n, 3500n) == True{} : Bool}

law ta_hold_below_floor_blocks:
  {K.ta_hold_ok(3499n, 3500n) == False{} : Bool}

# Configurable RSI trip line: strict >, and threshold 100 never trips.
law ta_rsi_strictly_above_trips:
  {K.ta_rsi_trips(91n, 90n) == True{} : Bool}

law ta_rsi_at_threshold_holds:
  {K.ta_rsi_trips(90n, 90n) == False{} : Bool}

law ta_rsi_threshold_100_never_trips:
  {K.ta_rsi_trips(100n, 100n) == False{} : Bool}

# The full vote requires every gate.
law ta_vote_all_gates_fire:
  {K.ta_vote(True{}, True{}, True{}, True{}) == True{} : Bool}

law ta_vote_disabled_quiet:
  {K.ta_vote(False{}, True{}, True{}, True{}) == False{} : Bool}

law ta_vote_hold_gate_quiet:
  {K.ta_vote(True{}, False{}, True{}, True{}) == False{} : Bool}

law ta_vote_confluence_quiet:
  {K.ta_vote(True{}, True{}, False{}, True{}) == False{} : Bool}

law ta_vote_pnl_gate_quiet:
  {K.ta_vote(True{}, True{}, True{}, False{}) == False{} : Bool}
# 10. Selection: an admission floor is inclusive at the boundary and strict
# below it, and RELAXING a floor can never un-admit a pool that qualified.
# (2026-11-26: absolute fees/volume floors of $3,000/$1M admitted 2 of 3,000
# pools; the same gate at $300/$250k admits 43. The door, not the engine.)
law floor_inclusive_at_boundary:
  {K.pool_admitted(5000n, 5000n) == True{} : Bool}

law floor_rejects_below:
  {K.pool_admitted(4999n, 5000n) == False{} : Bool}

law relaxed_floor_keeps_admitted_pool:
  {K.pool_admitted(6000n, 300n) == True{} : Bool}

law tightened_floor_drops_pool:
  {K.pool_admitted(6000n, 7000n) == False{} : Bool}

# 11. Capacity: the active scan set is bounded by TOP_K and MAX_POOLS no
# matter how many pools rank. A rising universe must not silently widen the
# cycle into an RPC bill.
law capacity_bounded_by_top_k:
  {K.active_count(500n, 40n, 80n) == 40n : Nat}

law capacity_bounded_by_max_pools:
  {K.active_count(500n, 100n, 80n) == 80n : Nat}

law capacity_never_exceeds_universe:
  {K.active_count(7n, 40n, 80n) == 7n : Nat}

# 11b. Dynamic hold: break-even time is cost x age / fees, so a faster fee
# rate can only shorten it and a bigger round trip can only lengthen it.
law hold_break_even_exact:
  {K.break_even_hold_h(500n, 4n, 25n) == 80n : Nat}

law hold_zero_cost_is_immediate:
  {K.break_even_hold_h(0n, 4n, 25n) == 0n : Nat}

law hold_faster_fees_shorter:
  {Nat.is_le(K.break_even_hold_h(500n, 4n, 50n), K.break_even_hold_h(500n, 4n, 25n)) == True{} : Bool}

law hold_bigger_cost_longer:
  {Nat.is_le(K.break_even_hold_h(2500n, 4n, 100n), K.break_even_hold_h(500n, 4n, 100n)) == False{} : Bool}

# The measured hold is used as-is when known — a cap would re-impose the fixed
# gate this policy removes (a 40% APR pool needs ~11 days; capping at 24h was
# the original bug moved from 12h to 24h).
law maturity_uses_measured_hold:
  {K.maturity_gate_s(1n, 12n, True{}) == 1n : Nat}

law maturity_uses_measured_hold_even_when_long:
  {K.maturity_gate_s(264n, 12n, True{}) == 264n : Nat}

law maturity_falls_back_when_unknown:
  {K.maturity_gate_s(0n, 12n, False{}) == 12n : Nat}

law maturity_explicit_cap_applies_only_when_asked:
  {K.maturity_gate_capped_s(264n, 24n) == 24n : Nat}

law maturity_explicit_cap_is_a_floor_when_under:
  {K.maturity_gate_capped_s(1n, 24n) == 1n : Nat}

# 12. Evolution: a hard safety floor survives any evolved threshold.
law hard_floor_survives_low_evolution:
  {K.with_hard_floor(10n, 120n) == 120n : Nat}

law hard_floor_survives_high_evolution:
  {K.with_hard_floor(500n, 120n) == 500n : Nat}

law hard_floor_at_exact_boundary:
  {K.with_hard_floor(120n, 120n) == 120n : Nat}

# 12. Entry momentum (normal/market lane): the boost is bounded and can only
# ever help a RISING pool. A falling pool keeps the static confidence — the
# drift gate rejects it anyway, but nothing here may reward the fall. Units
# are thousandths, so 0.05 = 50n and 0.565 = 565n.

# A falling pool gets no credit, whatever its magnitude.
law momentum_negative_never_credits:
  for m: Nat
  {K.momentum_scaled(True{}, m, 20n, 50n) == 0n : Nat}

law momentum_zero_drift_quiet:
  {K.momentum_scaled(False{}, 0n, 20n, 50n) == 0n : Nat}

# Unknown reference (no bin history) contributes zero instead of dividing.
law momentum_unknown_reference_quiet:
  {K.momentum_scaled(False{}, 20n, 0n, 50n) == 0n : Nat}

# A quarter of the reference earns a quarter of the weight (0.25 x 0.20 = 0.05).
law momentum_quarter_reference:
  {K.momentum_scaled(False{}, 5n, 20n, 200n) == 50n : Nat}

# Sub-unit drift keeps its fraction: 2/20 x 0.05 = 0.005 exactly. Truncating
# this is the defect the thousandths unit exists to prevent (hundredths gave 0).
law momentum_sub_unit_kept:
  {K.momentum_scaled(False{}, 2n, 20n, 50n) == 5n : Nat}

# The smallest real momentum rounds UP: 1/20 x 0.05 = 0.0025, and the TS
# helper rounds to 0.003. Flooring returned 0.002 and broke parity here.
law momentum_rounds_half_up:
  {K.momentum_scaled(False{}, 1n, 20n, 50n) == 3n : Nat}

law momentum_rounds_down_below_half:
  {K.momentum_scaled(False{}, 1n, 20n, 10n) == 1n : Nat}

# At and past the reference the boost saturates at the weight, never above it.
law momentum_saturates_at_reference:
  {K.momentum_scaled(False{}, 20n, 20n, 50n) == 50n : Nat}

law momentum_past_reference_saturates:
  {K.momentum_scaled(False{}, 500n, 20n, 50n) == 50n : Nat}

# Static confidence floor: no fees, no momentum -> 0.500.
law confidence_static_floor:
  {K.normal_conf_milli(0n, False{}, 0n, 20n, 50n) == 500n : Nat}

# feeIl 2.00 adds 0.100 and full momentum adds 0.050 -> 0.650, exactly the floor
# this feature exists to let a good pool reach.
law confidence_momentum_reaches_floor:
  {K.normal_conf_milli(2000n, False{}, 20n, 20n, 50n) == 650n : Nat}

# The parity vector from the TS source: feeIl 1.20, +2 bins of drift -> 0.565.
law confidence_sub_unit_momentum:
  {K.normal_conf_milli(1200n, False{}, 2n, 20n, 50n) == 565n : Nat}

# The same pool one bin into the trend: 0.5625 rounds to 0.563, not 0.562.
law confidence_rounds_half_up:
  {K.normal_conf_milli(1200n, False{}, 1n, 20n, 50n) == 563n : Nat}

# Contributions are combined BEFORE the single rounding: feeIl 1.25 (0.0625) plus
# 1 bin of drift (0.0025) is 0.565 exactly. Rounding each half up first gave
# 0.063 + 0.003 = 0.566 and broke parity with `normalEntryConfidence`.
law confidence_combined_rounding:
  {K.normal_conf_milli(1250n, False{}, 1n, 20n, 50n) == 565n : Nat}

# The same pool falling keeps the static 0.560: no momentum credit.
law confidence_falling_no_lift:
  {K.normal_conf_milli(1200n, True{}, 40n, 20n, 50n) == 560n : Nat}

# The 0.850 ceiling holds no matter how good the fees get, boost or not.
law confidence_ceiling_pin:
  {K.normal_conf_milli(10000n, False{}, 0n, 20n, 50n) == 850n : Nat}

law confidence_ceiling_holds_with_momentum:
  {K.normal_conf_milli(20000n, False{}, 20n, 20n, 50n) == 850n : Nat}

# Better fee quality never lowers confidence.
law confidence_monotone_in_fee_il:
  {Nat.is_le(K.normal_conf_milli(1200n, False{}, 0n, 20n, 50n), K.normal_conf_milli(2400n, False{}, 0n, 20n, 50n)) == True{} : Bool}

# ── Candidate gates + provenance-aware confidence ─────────────────────────

law candidate_happy_path:
  {K.candidate_gates(True{}, 2500n, 1200n, True{}, 900n, True{}, 600n, 100000n, 25000n) == True{} : Bool}

# Heuristic/fabricated volume can never satisfy the candidate gate.
law candidate_heuristic_never:
  {K.candidate_gates(True{}, 2500n, 1200n, False{}, 900n, True{}, 600n, 100000n, 25000n) == False{} : Bool}

# Exactly 1.5x the floor fails (strict >).
law candidate_ratio_at_1p5_fails:
  {K.candidate_gates(True{}, 1800n, 1200n, True{}, 900n, True{}, 600n, 100000n, 25000n) == False{} : Bool}

# Auth exactly 0.8 fails (strict >).
law candidate_auth_at_0p8_fails:
  {K.candidate_gates(True{}, 2500n, 1200n, True{}, 800n, True{}, 600n, 100000n, 25000n) == False{} : Bool}

# Unknown (modeled) fees skip the ratio leg entirely — never vote.
law candidate_unknown_fees_skip_ratio_leg:
  {K.candidate_gates(False{}, 0n, 1200n, True{}, 900n, True{}, 600n, 100000n, 25000n) == True{} : Bool}

law known_conf_unknown_everything_is_base:
  {K.confidence_from_known(False{}, 0n, False{}, 0n, True{}, 0n, 20n, 50n) == 500n : Nat}

law known_conf_vol_only_below_auth_floor:
  {K.confidence_from_known(True{}, 700n, False{}, 0n, True{}, 0n, 20n, 50n) == 600n : Nat}

law known_conf_signals_sum:
  {K.confidence_from_known(True{}, 900n, True{}, 600n, False{}, 20n, 20n, 50n) == 785n : Nat}

law known_conf_ceiling:
  {K.confidence_from_known(True{}, 1000n, True{}, 1000n, False{}, 20n, 20n, 50n) == 850n : Nat}

law lane_conf_unmeasured_is_base:
  {K.lane_conf(False{}, 20000n, 700n, 100n, 900n) == 700n : Nat}

law lane_conf_measured_formula:
  {K.lane_conf(True{}, 1000n, 700n, 100n, 900n) == 800n : Nat}

law lane_conf_measured_cap:
  {K.lane_conf(True{}, 20000n, 700n, 100n, 900n) == 900n : Nat}

# ── Equity trailing stop ────────────────────────────────────────────────────

# Equity is mark plus net banked fees; recompounded amounts are subtracted
# back out (they already sit inside the mark after redeposit).
law equity_adds_net_banked:
  {K.equity_cents(10000n, 500n, 200n) == 10300n : Nat}

# Banked fees fully recompounded contribute nothing — equity is the mark.
law equity_fully_recompounded_is_mark:
  {K.equity_cents(10000n, 300n, 300n) == 10000n : Nat}

# Over-recompounded (legacy rows) saturates at the mark, never below it.
law equity_never_below_mark:
  {K.equity_cents(10000n, 100n, 900n) == 10000n : Nat}

# The peak only ever ratchets up, and at least to the current equity.
law equity_peak_ratchets:
  {K.equity_peak_c(11000n, 10300n) == 11000n : Nat}

law equity_peak_takes_new_high:
  {K.equity_peak_c(11000n, 11500n) == 11500n : Nat}

# A 10% equity dip from the peak reads exactly 100 milli.
law drawdown_ten_percent:
  {K.drawdown_milli(11000n, 9900n) == 100n : Nat}

# Quantization band edge: a 10.04% dip rounds DOWN to 100 milli, so composed
# with trailing_fires' strict > at a 100 milli threshold it does NOT fire —
# the documented divergence from the TS float compare (see kernels.bend).
law drawdown_milli_quantizes_down_to_threshold:
  {K.drawdown_milli(10000n, 8996n) == 100n : Nat}

# Equity at/above the peak is zero drawdown (fresh-high cycles never breach).
law drawdown_at_peak_zero:
  {K.drawdown_milli(11000n, 11000n) == 0n : Nat}

law drawdown_above_peak_zero:
  {K.drawdown_milli(11000n, 12000n) == 0n : Nat}

# Degenerate peak (no capital at risk recorded) reads zero, never NaN/Inf.
law drawdown_zero_peak_zero:
  {K.drawdown_milli(0n, 5000n) == 0n : Nat}

# Counter: breach increments, recovery resets to zero.
law breach_count_increments:
  {K.next_breach_count(True{}, 1n) == 2n : Nat}

law breach_count_resets_on_recovery:
  {K.next_breach_count(False{}, 3n) == 0n : Nat}

# Fire: breached past threshold with the required confirmations reached.
law trailing_fires_when_confirmed:
  {K.trailing_fires(False{}, 150n, 100n, 2n, 2n) == True{} : Bool}

# One noisy breach never fires with the default 2-cycle confirmation.
law trailing_single_breach_holds:
  {K.trailing_fires(False{}, 150n, 100n, 1n, 2n) == False{} : Bool}

# Exactly AT the threshold does not breach (strict >).
law trailing_at_threshold_holds:
  {K.trailing_fires(False{}, 100n, 100n, 5n, 2n) == False{} : Bool}

# Launch positions are exempt no matter the drawdown or confirmations.
law trailing_launch_exempt:
  {K.trailing_fires(True{}, 900n, 100n, 9n, 2n) == False{} : Bool}

# ── TA maturity floor (BR8) ─────────────────────────────────────────────────

# Floor off: static hold governs no matter the fees.
law ta_maturity_floor_off_is_static:
  {K.ta_maturity_h(False{}, 9999n, 10n, 100n, 12n, 2n) == 2n : Nat}

# Cliff guard: accrued $0.01 vs $5 roundtrip at 1h — the break-even identity
# would say 500h; the guard substitutes the 12h fallback instead.
law ta_maturity_cliff_guard:
  {K.ta_maturity_h(True{}, 1n, 500n, 1n, 12n, 0n) == 12n : Nat}

# Accrued exactly covers the round trip at 6h: break-even IS the age.
law ta_maturity_breakeven_at_cover:
  {K.ta_maturity_h(True{}, 100n, 100n, 6n, 12n, 0n) == 6n : Nat}

# Accrued 2x roundtrip at 6h: break-even halves to 3h.
law ta_maturity_breakeven_halves:
  {K.ta_maturity_h(True{}, 200n, 100n, 6n, 12n, 0n) == 3n : Nat}

# Zero age is unmeasurable -> fallback branch (never zero).
law ta_maturity_zero_age_fallback:
  {K.ta_maturity_h(True{}, 100n, 100n, 0n, 12n, 0n) == 12n : Nat}

# Zero roundtrip is unmeasurable -> fallback branch.
law ta_maturity_zero_roundtrip_fallback:
  {K.ta_maturity_h(True{}, 100n, 0n, 6n, 12n, 0n) == 12n : Nat}

# A larger static hold always dominates the dynamic value.
law ta_maturity_static_dominates:
  {K.ta_maturity_h(True{}, 200n, 100n, 6n, 12n, 24n) == 24n : Nat}

# Uncovered fees with static above fallback: static governs.
law ta_maturity_uncovered_static_wins:
  {K.ta_maturity_h(True{}, 1n, 500n, 1n, 12n, 24n) == 24n : Nat}

# Quantization band: sub-hour break-even (TS 20min) rounds to 0h in the
# kernel — the documented ±0.5h band edge, pinned so it cannot widen.
law ta_maturity_subhour_rounds_to_zero:
  {K.ta_maturity_h(True{}, 300n, 100n, 1n, 12n, 0n) == 0n : Nat}

# Sub-cent money rounds to 0c on both sides -> RT=0 fallback branch.
law ta_maturity_subcent_rounds_to_fallback:
  {K.ta_maturity_h(True{}, 0n, 0n, 6n, 12n, 0n) == 12n : Nat}

# ── Yield-regression predicate (BR9) ────────────────────────────────────────

# APR decayed past half the entry baseline fires.
law yield_regression_fires_below_half:
  {K.yield_regression_fires(4000n, 10000n, 500n) == True{} : Bool}

# Exactly AT the threshold holds (strict <).
law yield_regression_at_threshold_holds:
  {K.yield_regression_fires(5000n, 10000n, 500n) == False{} : Bool}

# No entry baseline (0) never fires.
law yield_regression_zero_entry_holds:
  {K.yield_regression_fires(100n, 0n, 500n) == False{} : Bool}

# Zero current print never fires (live poolFeeAprPct > 0 gate).
law yield_regression_zero_current_holds:
  {K.yield_regression_fires(0n, 10000n, 500n) == False{} : Bool}

# Above threshold (just under entry) holds.
law yield_regression_slight_decay_holds:
  {K.yield_regression_fires(9000n, 10000n, 500n) == False{} : Bool}

# pct = 0 disables the exit entirely (the sweep off-switch).
law yield_regression_zero_pct_never_fires:
  {K.yield_regression_fires(100n, 10000n, 0n) == False{} : Bool}

# ── Expected-profit ENTER gate (BR10) ───────────────────────────────────────

# Unmeasurable expected value fails open — never blocks.
law expected_profit_unmeasurable_passes:
  {K.expected_profit_blocks(False{}, 0n, 9999n, 0n) == False{} : Bool}

# Zero gross income never covers any round trip.
law expected_profit_zero_gross_blocks:
  {K.expected_profit_blocks(True{}, 0n, 500n, 0n) == True{} : Bool}

# Comfortably profitable passes.
law expected_profit_profitable_passes:
  {K.expected_profit_blocks(True{}, 1000n, 100n, 0n) == False{} : Bool}

# Frontier equality blocks (live pass condition is strict >).
law expected_profit_frontier_blocks:
  {K.expected_profit_blocks(True{}, 600n, 500n, 100n) == True{} : Bool}

# One cent past the frontier passes.
law expected_profit_past_frontier_passes:
  {K.expected_profit_blocks(True{}, 601n, 500n, 100n) == False{} : Bool}

# A positive min-net allowance blocks thin-but-positive expectancy:
# gross 550 vs cost 500 nets 50 <= allowance 100.
law expected_profit_min_net_shifts_frontier:
  {K.expected_profit_blocks(True{}, 550n, 500n, 100n) == True{} : Bool}

# ── Volume-authenticity EXIT (BR11) ─────────────────────────────────────────

law volume_auth_fires_below_threshold:
  {K.volume_auth_fires(True{}, 650n, 700n) == True{} : Bool}

law volume_auth_at_threshold_holds:
  {K.volume_auth_fires(True{}, 700n, 700n) == False{} : Bool}

law volume_auth_unmeasured_never_fires:
  {K.volume_auth_fires(False{}, 0n, 700n) == False{} : Bool}

# ── Normal-lane cap (AX-I) ────────────────────────────────────────────────

law lane_cap_zero_means_unlimited:
  {K.lane_cap_allows(99n, 0n) == True{} : Bool}

law lane_cap_below_allows:
  {K.lane_cap_allows(2n, 3n) == True{} : Bool}

law lane_cap_at_cap_blocks:
  {K.lane_cap_allows(3n, 3n) == False{} : Bool}
