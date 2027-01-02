import PrismFormal.Kernels

/-!
# Laws: strategy invariants (the `lake build` proof gate).

Ported law-for-law from the retired Bend `LAWS.bend` in the Lean migration
(2026-12); theorem names match the Bend law names. Add new laws here
alongside the kernel + TS parity vectors. Closed and Bool-quantified laws
close by `decide`; Nat-quantified laws reduce definitionally after `intro`.
-/

/-- `min a x ≤ min a y` when `x ≤ y` (Lean core has no named `min` monotonicity lemma). -/
private theorem min_right_mono (a x y : Nat) (h : x ≤ y) : min a x ≤ min a y := by
  by_cases hx : x ≤ a
  · by_cases hy : y ≤ a
    · rw [Nat.min_eq_right hx, Nat.min_eq_right hy]; exact h
    · rw [Nat.min_eq_right hx, Nat.min_eq_left (by omega)]; exact hx
  · have hax : a ≤ x := by omega
    have hay : a ≤ y := by omega
    rw [Nat.min_eq_left hax, Nat.min_eq_left hay]
    exact Nat.le_refl a

/-- `min x c ≤ min y c` when `x ≤ y`. -/
private theorem min_const_right_mono (x y c : Nat) (h : x ≤ y) : min x c ≤ min y c := by
  by_cases hx : x ≤ c
  · by_cases hy : y ≤ c
    · rw [Nat.min_eq_left hx, Nat.min_eq_left hy]; exact h
    · rw [Nat.min_eq_left hx, Nat.min_eq_right (by omega)]; exact hx
  · have hxc : c ≤ x := by omega
    have hyc : c ≤ y := by omega
    rw [Nat.min_eq_right hxc, Nat.min_eq_right hyc]
    exact Nat.le_refl c

theorem band_runaway : (clamp_thr (1392) (30) (300)) = 300 := by decide

theorem band_cap_twenty : (clamp_thr (2000) (30) (300)) = 300 := by decide

theorem band_floor : (clamp_thr (5) (30) (300)) = 30 := by decide

theorem band_passthrough : (clamp_thr (120) (30) (300)) = 120 := by decide

theorem evolve_single_nudge : (evolve_thr (120) (true) (1060) (100) (20) (100) (30) (300)) = 144 := by decide

theorem evolve_ceiling_pins : (evolve_thr (280) (true) (1060) (100) (20) (100) (30) (300)) = 300 := by decide

theorem evolve_floor_pins : (evolve_thr (30) (false) (50) (100) (20) (100) (30) (300)) = 30 := by decide

theorem modeled_never_blocks_enter : ∀ (a : Bool) (k : Bool), (enter_blocked (a) (k) (10) (120)) = ((a) && (k)) := by decide

theorem high_ratio_never_blocks : ∀ (a : Bool) (k : Bool), (enter_blocked (a) (k) (500) (120)) = false := by decide

theorem modeled_never_forces_exit : ∀ (k : Bool) (m : Bool) (b : Bool),
    (fee_exit_fires (k) (m) (b) (10)) = ((k) && ((m) && (b))) := by decide

/-- The bin-utilization veto: an unknown bin reserve set never fires the fee/IL
EXIT, whatever the ratio says. With bins unknown the IL multiplier sits at its
1x minimum, so the ratio is untrustworthy rather than low — it gets no vote.
This is the launch lane's rule stated in the proven predicate (the #774 review
finding: the lane carried the veto in TS only). -/
theorem fee_exit_requires_bin_known : ∀ (k : Bool) (m : Bool) (r : Nat),
    (fee_exit_fires (k) (m) (false) (r)) = false := by intro k m r; simp [fee_exit_fires]

/-- The launch lane is always mature, so its rule is exactly the veto plus the
ratio: it still cannot fire on unknown bins. -/
theorem fee_exit_launch_lane_requires_bin_known : ∀ (k : Bool) (r : Nat),
    (fee_exit_fires (k) (true) (false) (r)) = false := by
  intro k r; exact fee_exit_requires_bin_known k true r

/-- Veto-less twin of `fee_exit_fires`: the predicate the launch lane would
carry if `binUtilizationKnown` were bolted on beside the kernel instead of
being a kernel input. This is the negative control the laws are stated
against — it must be told apart from the spec. -/
private def fee_exit_fires_no_bin_veto (known mature _bin_known : Bool) (ratio : Nat) : Bool :=
  known && (mature && decide (ratio < 50))

/-- Control: the veto-less predicate DOES fire on unknown bins (ratio 0.4,
mature, measured — exactly the launch-lane shape the review found). -/
theorem bin_veto_missing_fires_on_unknown_bins :
    fee_exit_fires_no_bin_veto (true) (true) (false) (40) = true := by decide

/-- Control: the spec is quiet on the same inputs, so the difference is real
and not a rewording of the same predicate. -/
theorem bin_veto_spec_quiet_on_unknown_bins :
    fee_exit_fires (true) (true) (false) (40) = false := by decide

/-- The veto is the ONLY difference between the defect and the spec: wherever
they disagree, the bin reserves were unknown. A mutation that drops the veto
therefore cannot hide behind any other input combination. -/
theorem bin_veto_is_the_only_difference :
    ∀ (k m b : Bool) (r : Nat),
      fee_exit_fires_no_bin_veto k m b r ≠ fee_exit_fires k m b r → b = false := by
  intro k m b r h
  cases b with
  | true => exact absurd (by simp [fee_exit_fires, fee_exit_fires_no_bin_veto]) h
  | false => rfl

theorem capital_exit_free : ∀ (c : Nat), (capital_exit (true) (c)) = true := by intro c; rfl

theorem capital_exit_quiet : ∀ (c : Nat), (capital_exit (false) (c)) = false := by intro c; rfl

theorem accrual_datapi_only : ∀ (p : Bool) (o : Bool), (accrual_allowed (p) (o) (false)) = false := by decide

theorem accrual_paper_no_pubkey : ∀ (p : Bool) (o : Bool), (accrual_allowed (p) (o) (true)) = ((p) && ((!(o)))) := by decide

theorem drift_strict_floor : ∀ (m : Nat), (drift_rejects (true) (m) (8)) = (decide ((8) < (m))) := by intro m; rfl

theorem drift_uphill_passes : ∀ (m : Nat), (drift_rejects (false) (m) (8)) = false := by intro m; rfl

theorem ta_overbought_fires : ∀ (b : Bool) (m : Bool), (ta_exhausted (true) (b) (m)) = ((b) || (m)) := by decide

theorem ta_single_signal_quiet : ∀ (b : Bool) (m : Bool), (ta_exhausted (false) (b) (m)) = false := by decide

theorem ta_cold_start_quiet : (ta_exhausted (true) (false) (false)) = false := by decide

theorem ta_gate_disabled_quiet : ∀ (k : Bool) (e : Bool) (b : Bool), (ta_enter_blocked (false) (k) (e) (b)) = false := by decide

theorem ta_gate_unknown_quiet : ∀ (e : Bool) (b : Bool), (ta_enter_blocked (true) (false) (e) (b)) = false := by decide

theorem ta_gate_top_blocks : ∀ (b : Bool), (ta_enter_blocked (true) (true) (true) (b)) = true := by decide

theorem ta_gate_broken_blocks : ∀ (e : Bool), (ta_enter_blocked (true) (true) (e) (true)) = true := by decide

theorem ta_gate_calm_allows : (ta_enter_blocked (true) (true) (false) (false)) = false := by decide

/-- RWA market-hours guard: disabled is inert for both ENTER and EXIT. -/
theorem rwa_gate_disabled_quiet :
    ∀ (is_rwa market_open has_open_position : Bool),
      (rwa_market_hours_blocks_enter false is_rwa market_open) = false ∧
        (rwa_market_hours_exits false is_rwa market_open has_open_position) = false := by decide

/-- RWA market-hours guard: a non-RWA pool is inert for both ENTER and EXIT. -/
theorem rwa_gate_non_rwa_quiet :
    ∀ (enabled market_open has_open_position : Bool),
      (rwa_market_hours_blocks_enter enabled false market_open) = false ∧
        (rwa_market_hours_exits enabled false market_open has_open_position) = false := by decide

/-- RWA market-hours guard: an open US session allows ENTER and never exits. -/
theorem rwa_gate_open_allows :
    ∀ (enabled is_rwa has_open_position : Bool),
      (rwa_market_hours_blocks_enter enabled is_rwa true) = false ∧
        (rwa_market_hours_exits enabled is_rwa true has_open_position) = false := by decide

/-- RWA market-hours guard: closed session + enabled RWA pool blocks ENTER. -/
theorem rwa_gate_closed_rwa_blocks_enter :
    (rwa_market_hours_blocks_enter true true false) = true := by decide

/-- RWA market-hours guard: closed-session EXIT fires iff a position is open. -/
theorem rwa_gate_closed_rwa_exits_iff_open_position :
    ∀ (has_open_position : Bool),
      (rwa_market_hours_exits true true false has_open_position) = has_open_position := by
  decide

/-- TP-ladder hit strictly dominates TA-exhaustion and any loss-side signal. -/
theorem exit_order_tp_wins_over_all : ∀ (ta loss : Bool), (exit_order (true) (ta) (loss)) = 1 := by decide

/-- TA-exhaustion dominates a loss-side signal only when TP did not hit. -/
theorem exit_order_ta_wins_without_tp : ∀ (loss : Bool), (exit_order (false) (true) (loss)) = 2 := by decide

/-- A loss-side signal alone picks code 3. -/
theorem exit_order_loss_only : (exit_order (false) (false) (true)) = 3 := by decide

/-- No exit signal returns the hold code 0. -/
theorem exit_order_hold_none : (exit_order (false) (false) (false)) = 0 := by decide

/-- The exit-order projection is total and injective on its four outcomes. -/
theorem exit_order_cases_exhaustive :
    (exit_order (true) (true) (true) = 1 ∧
     exit_order (false) (true) (true) = 2 ∧
     exit_order (false) (false) (true) = 3 ∧
     exit_order (false) (false) (false) = 0) := by decide

theorem flat_round_trip_no_gain : (realized_gain_c (2288) (300) (0) (0) (1988)) = 0 := by decide

theorem flat_round_trip_no_loss : (realized_loss_c (2288) (300) (0) (0) (1988)) = 0 := by decide

theorem rent_booked_as_profit_without_overhead : (realized_gain_c (2288) (0) (0) (0) (1988)) = 300 := by decide

theorem overhead_never_credits : (net_withdrawn (2288) (300)) = 1988 := by decide

theorem overhead_above_withdrawal_floors : (net_withdrawn (200) (300)) = 0 := by decide

theorem real_loss_still_loss : (realized_loss_c (1800) (300) (0) (0) (1988)) = 488 := by decide

theorem real_loss_not_a_gain : (realized_gain_c (1800) (300) (0) (0) (1988)) = 0 := by decide

theorem real_gain_survives : (realized_gain_c (2500) (300) (0) (0) (1988)) = 212 := by decide

theorem prior_fees_credit : (realized_gain_c (2288) (300) (500) (0) (1988)) = 500 := by decide

theorem close_costs_on_flat_trip_are_loss : (realized_net_loss_c (2288) (300) (25) (0) (0) (1988)) = 25 := by decide

theorem close_costs_on_flat_trip_no_gain : (realized_net_gain_c (2288) (300) (25) (0) (0) (1988)) = 0 := by decide

theorem close_costs_reduce_gain : (realized_net_gain_c (2500) (300) (25) (0) (0) (1988)) = 187 := by decide

theorem fees_cover_close_costs : (realized_net_gain_c (2288) (300) (25) (500) (0) (1988)) = 475 := by decide

theorem close_costs_saturate_at_zero : (realized_net_gain_c (200) (300) (50) (0) (0) (1988)) = 0 := by decide

theorem close_costs_saturation_loss_counts_all_debits : (realized_net_loss_c (200) (300) (50) (0) (0) (1988)) = 2138 := by decide

theorem realized_unknown_overhead_unbooked : ∀ (ge legs : Bool) (g l : Nat), (booked_realized (false) (ge) (legs) (g) (l)) = (false, 0) := by intro ge legs g l; rfl

theorem realized_below_overhead_unbooked : ∀ (known legs : Bool) (g l : Nat), (booked_realized (known) (false) (legs) (g) (l)) = (false, 0) := by intro known legs g l; simp [booked_realized]

theorem realized_unpriced_legs_unbooked : ∀ (known ge : Bool) (g l : Nat), (booked_realized (known) (ge) (false) (g) (l)) = (false, 0) := by intro known ge g l; simp [booked_realized]

theorem realized_fully_priced_preserves_cents : ∀ (g l : Nat), (booked_realized (true) (true) (true) (g) (l)) = (true, g + l) := by intro g l; rfl

theorem min_ticket_zero_minimum_off : ∀ (size : Nat), (min_ticket_blocks (size) (0)) = false := by intro size; simp [min_ticket_blocks]

theorem min_ticket_zero_size_passes : ∀ (minimum : Nat), (min_ticket_blocks (0) (minimum)) = false := by intro minimum; simp [min_ticket_blocks]

theorem min_ticket_only_blocks_below_positive_minimum : ∀ (size minimum : Nat), (min_ticket_blocks (size) (minimum)) = (decide (0 < size) && decide (0 < minimum) && decide (size < minimum)) := by intro size minimum; rfl

theorem new_bin_array_rent_zero : new_bin_array_rent_lamports 0 = 0 := by rfl

theorem new_bin_array_rent_one : new_bin_array_rent_lamports 1 = 71437440 := by rfl

theorem new_bin_array_rent_is_count_times_constant : ∀ (count : Nat), new_bin_array_rent_lamports count = count * 71437440 := by intro count; rfl

theorem new_bin_array_rent_monotone : ∀ (a b : Nat), a ≤ b → new_bin_array_rent_lamports a ≤ new_bin_array_rent_lamports b := by
  intro a b h
  exact Nat.mul_le_mul_right _ h

theorem new_bin_array_abort_disabled : ∀ (count : Nat), new_bin_array_rent_abort false count = false := by intro count; rfl

theorem new_bin_array_abort_zero : ∀ (enabled : Bool), new_bin_array_rent_abort enabled 0 = false := by intro enabled; cases enabled <;> rfl

theorem new_bin_array_abort_positive : ∀ (enabled : Bool) (count : Nat), 0 < count → new_bin_array_rent_abort enabled count = enabled := by
  intro enabled count h
  cases enabled with
  | false => rfl
  | true => simp [new_bin_array_rent_abort, h]

theorem dynamic_min_ticket_zero_pct_is_static : ∀ (static equity : Nat), dynamic_min_ticket_cents static equity 0 = static := by intro static equity; simp [dynamic_min_ticket_cents]

theorem dynamic_min_ticket_ge_static : ∀ (static equity pct : Nat), static ≤ dynamic_min_ticket_cents static equity pct := by intro static equity pct; exact Nat.le_max_left _ _

theorem dynamic_min_ticket_zero_equity_is_static : ∀ (static pct : Nat), dynamic_min_ticket_cents static 0 pct = static := by intro static pct; simp [dynamic_min_ticket_cents]

theorem dynamic_max_ticket_zero_pct_is_static : ∀ (static equity : Nat), dynamic_max_ticket_cents static equity 0 = static := by
  intro static equity
  rfl

theorem dynamic_max_ticket_zero_equity_is_static : ∀ (static pct : Nat), dynamic_max_ticket_cents static 0 pct = static := by
  intro static pct
  cases pct <;> rfl

theorem dynamic_max_ticket_le_static : ∀ (static equity pct : Nat), dynamic_max_ticket_cents static equity pct ≤ static := by
  intro static equity pct
  cases pct with
  | zero => simp [dynamic_max_ticket_cents]
  | succ p =>
      cases equity with
      | zero => simp [dynamic_max_ticket_cents]
      | succ e => exact Nat.min_le_left _ _

theorem dynamic_max_ticket_respects_pct_when_positive : ∀ (static equity pct : Nat), 0 < pct → 0 < equity → dynamic_max_ticket_cents static equity pct = min static ((equity * pct) / 10000) := by
  intro static equity pct hpct heq
  cases pct with
  | zero => omega
  | succ p =>
      cases equity with
      | zero => omega
      | succ e => rfl

theorem dynamic_max_ticket_enabled_le_pct : ∀ (static equity pct : Nat), 0 < pct → 0 < equity → dynamic_max_ticket_cents static equity pct ≤ (equity * pct) / 10000 := by
  intro static equity pct hpct heq
  rw [dynamic_max_ticket_respects_pct_when_positive static equity pct hpct heq]
  exact Nat.min_le_right _ _

/-- Monotone in equity on the enabled domain (`pct > 0`, positive equities);
the zero-equity boundary is the documented "percentage cap disabled" sentinel
and returns the static ceiling. -/
theorem dynamic_max_ticket_monotone_equity : ∀ (static pct e1 e2 : Nat), 0 < pct → 0 < e1 → e1 ≤ e2 → dynamic_max_ticket_cents static e1 pct ≤ dynamic_max_ticket_cents static e2 pct := by
  intro static pct e1 e2 hpct he1 hle
  cases pct with
  | zero => omega
  | succ p =>
      cases e1 with
      | zero => omega
      | succ e1 =>
          cases e2 with
          | zero => omega
          | succ e2 =>
              exact min_right_mono static _ _ (Nat.div_le_div_right (Nat.mul_le_mul_right (p + 1) (by omega : e1 + 1 ≤ e2 + 1)))

/-- Monotone in percentage on the enabled domain (`equity > 0`, positive
percentages). -/
theorem dynamic_max_ticket_monotone_pct : ∀ (static equity p1 p2 : Nat), 0 < equity → 0 < p1 → p1 ≤ p2 → dynamic_max_ticket_cents static equity p1 ≤ dynamic_max_ticket_cents static equity p2 := by
  intro static equity p1 p2 he hp1 hle
  cases p1 with
  | zero => omega
  | succ p1 =>
      cases p2 with
      | zero => omega
      | succ p2 =>
          cases equity with
          | zero => omega
          | succ e =>
              exact min_right_mono static _ _ (Nat.div_le_div_right (Nat.mul_le_mul_left (e + 1) (by omega : p1 + 1 ≤ p2 + 1)))

theorem dynamic_max_ticket_concrete_vector : dynamic_max_ticket_cents (50000) (100000) (4000) = 40000 := by decide

theorem dynamic_max_ticket_concrete_static_wins : dynamic_max_ticket_cents (50000) (200000) (4000) = 50000 := by decide

/-- `capEntrySizeToPercentageCeiling`: never raises a finalized size. -/
theorem cap_entry_size_pct_non_raising : ∀ (size equity pct : Nat), cap_entry_size_pct_c size equity pct ≤ size := by
  intro size equity pct
  cases pct with
  | zero => simp [cap_entry_size_pct_c]
  | succ p =>
      cases equity with
      | zero => simp [cap_entry_size_pct_c]
      | succ e => exact Nat.min_le_left _ _

/-- An enabled percentage ceiling (position pct/equity) bounds the capped size. -/
theorem cap_entry_size_pct_respects_ceiling : ∀ (size equity pct : Nat), 0 < pct → 0 < equity → cap_entry_size_pct_c size equity pct ≤ (equity * pct) / 10000 := by
  intro size equity pct hpct heq
  cases pct with
  | zero => omega
  | succ p =>
      cases equity with
      | zero => omega
      | succ e =>
          exact Nat.min_le_right _ _

theorem cap_entry_size_pct_zero_pct_is_identity : ∀ (size equity : Nat), cap_entry_size_pct_c size equity 0 = size := by
  intro size equity
  rfl

theorem cap_entry_size_pct_zero_equity_is_identity : ∀ (size pct : Nat), cap_entry_size_pct_c size 0 pct = size := by
  intro size pct
  cases pct <;> rfl

theorem cap_entry_size_pct_caps_over_ceiling : ∀ (size equity pct : Nat), 0 < pct → 0 < equity → (equity * pct) / 10000 ≤ size → cap_entry_size_pct_c size equity pct = (equity * pct) / 10000 := by
  intro size equity pct hpct heq hcap
  cases pct with
  | zero => omega
  | succ p =>
      cases equity with
      | zero => omega
      | succ e => exact Nat.min_eq_right hcap

theorem cap_entry_size_pct_keeps_size_below_ceiling : ∀ (size equity pct : Nat), 0 < pct → 0 < equity → size ≤ (equity * pct) / 10000 → cap_entry_size_pct_c size equity pct = size := by
  intro size equity pct hpct heq hsize
  cases pct with
  | zero => omega
  | succ p =>
      cases equity with
      | zero => omega
      | succ e => exact Nat.min_eq_left hsize

/-- Active-band depth share cap (`active_depth_cap_cents` /
`activeBandDepthCapUsd`): never raises a raw ticket. -/
theorem active_depth_cap_non_raising :
    ∀ (raw depth bps : Nat), active_depth_cap_cents raw depth bps ≤ raw := by
  intro raw depth bps
  cases bps with
  | zero => simp [active_depth_cap_cents]
  | succ b =>
      cases depth with
      | zero => simp [active_depth_cap_cents]
      | succ d => exact Nat.min_le_left _ _

/-- An enabled depth share (positive bps and positive depth) bounds the capped ticket. -/
theorem active_depth_cap_respects_share :
    ∀ (raw depth bps : Nat),
      0 < bps → 0 < depth → active_depth_cap_cents raw depth bps ≤ (depth * bps) / 10000 := by
  intro raw depth bps hbps hdepth
  cases bps with
  | zero => omega
  | succ b =>
      cases depth with
      | zero => omega
      | succ d => exact Nat.min_le_right _ _

theorem active_depth_cap_zero_bps_is_identity :
    ∀ (raw depth : Nat), active_depth_cap_cents raw depth 0 = raw := by
  intro raw depth
  rfl

theorem active_depth_cap_zero_depth_is_identity :
    ∀ (raw bps : Nat), active_depth_cap_cents raw 0 bps = raw := by
  intro raw bps
  cases bps <;> rfl

theorem active_depth_cap_caps_over_share :
    ∀ (raw depth bps : Nat),
      0 < bps → 0 < depth → (depth * bps) / 10000 ≤ raw →
        active_depth_cap_cents raw depth bps = (depth * bps) / 10000 := by
  intro raw depth bps hbps hdepth hcap
  cases bps with
  | zero => omega
  | succ b =>
      cases depth with
      | zero => omega
      | succ d => exact Nat.min_eq_right hcap

theorem active_depth_cap_keeps_size_below_share :
    ∀ (raw depth bps : Nat),
      0 < bps → 0 < depth → raw ≤ (depth * bps) / 10000 →
        active_depth_cap_cents raw depth bps = raw := by
  intro raw depth bps hbps hdepth hsize
  cases bps with
  | zero => omega
  | succ b =>
      cases depth with
      | zero => omega
      | succ d => exact Nat.min_eq_left hsize

/-- Monotone in the raw ticket: a larger request never caps below a smaller one. -/
theorem active_depth_cap_monotone_raw :
    ∀ (r1 r2 depth bps : Nat),
      r1 ≤ r2 → active_depth_cap_cents r1 depth bps ≤ active_depth_cap_cents r2 depth bps := by
  intro r1 r2 depth bps hle
  cases bps with
  | zero => simp [active_depth_cap_cents, hle]
  | succ b =>
      cases depth with
      | zero => simp [active_depth_cap_cents, hle]
      | succ d =>
          simp only [active_depth_cap_cents]
          exact min_const_right_mono r1 r2 ((d + 1) * (b + 1) / 10000) hle

/-- Monotone in measured depth on the enabled domain (positive bps, positive depths). -/
theorem active_depth_cap_monotone_depth :
    ∀ (raw d1 d2 bps : Nat),
      0 < bps → 0 < d1 → d1 ≤ d2 →
        active_depth_cap_cents raw d1 bps ≤ active_depth_cap_cents raw d2 bps := by
  intro raw d1 d2 bps hbps hd1 hle
  cases bps with
  | zero => omega
  | succ b =>
      cases d1 with
      | zero => omega
      | succ d =>
          cases d2 with
          | zero => omega
          | succ d2 =>
              simp only [active_depth_cap_cents]
              exact min_right_mono raw _ _
                (Nat.div_le_div_right
                  (Nat.mul_le_mul_right (b + 1) (by omega : d + 1 ≤ d2 + 1)))

/-- Monotone in the configured share on the enabled domain (positive depth, positive bps). -/
theorem active_depth_cap_monotone_bps :
    ∀ (raw depth b1 b2 : Nat),
      0 < depth → 0 < b1 → b1 ≤ b2 →
        active_depth_cap_cents raw depth b1 ≤ active_depth_cap_cents raw depth b2 := by
  intro raw depth b1 b2 hdepth hb1 hle
  cases b1 with
  | zero => omega
  | succ b =>
      cases b2 with
      | zero => omega
      | succ b2 =>
          cases depth with
          | zero => omega
          | succ d =>
              simp only [active_depth_cap_cents]
              exact min_right_mono raw _ _
                (Nat.div_le_div_right
                  (Nat.mul_le_mul_left (d + 1) (by omega : b + 1 ≤ b2 + 1)))

theorem active_depth_cap_concrete_vector :
    active_depth_cap_cents (50000) (100000) (1500) = 15000 := by decide

theorem active_depth_cap_concrete_raw_below_share :
    active_depth_cap_cents (5000) (100000) (1500) = 5000 := by decide

theorem exit_impact_zero_spot_never_blocks : ∀ (quoted max_bps : Nat), (exit_impact_blocks (0) (quoted) (max_bps)) = false := by intro quoted max_bps; simp [exit_impact_blocks]

theorem exit_impact_quoted_at_or_above_spot_never_blocks : ∀ (spot quoted max_bps : Nat), spot ≤ quoted → (exit_impact_blocks (spot) (quoted) (max_bps)) = false := by intro spot quoted max_bps h; simp [exit_impact_blocks, Nat.sub_eq_zero_of_le h]

theorem exit_impact_only_blocks_strictly_above_max : ∀ (spot quoted max_bps : Nat), (exit_impact_blocks (spot) (quoted) (max_bps)) = (decide (0 < spot) && decide (max_bps * spot < (spot - quoted) * 10000)) := by intro spot quoted max_bps; rfl

theorem exit_impact_at_max_passes : (exit_impact_blocks (10000) (9500) (500)) = false := by decide

theorem exit_impact_one_cent_below_max_blocks : (exit_impact_blocks (10000) (9499) (500)) = true := by decide

theorem exit_impact_field_vector_blocks : (exit_impact_blocks (2973) (2506) (500)) = true := by decide

/-! ## Settlement quote shortfall + dyadic chunk consumption -/

theorem settlement_shortfall_zero_spot_is_zero : ∀ (quoted : Nat), settlement_shortfall_bps (0) (quoted) = 0 := by intro quoted; rfl

theorem settlement_shortfall_quoted_at_or_above_spot_is_zero : ∀ (spot quoted : Nat), spot ≤ quoted → settlement_shortfall_bps spot quoted = 0 := by
  intro spot quoted hle
  cases spot with
  | zero => rfl
  | succ s =>
      have hsub : (s + 1) - quoted = 0 := Nat.sub_eq_zero_of_le hle
      simp [settlement_shortfall_bps, hsub]

theorem settlement_shortfall_concrete_field_case : settlement_shortfall_bps (3000) (2529) = 1570 := by decide

theorem settlement_shortfall_blocks_zero_spot_never : ∀ (quoted max_bps : Nat), settlement_shortfall_blocks (0) (quoted) (max_bps) = false := by intro quoted max_bps; simp [settlement_shortfall_blocks]

theorem settlement_shortfall_blocks_quoted_at_or_above_spot_never : ∀ (spot quoted max_bps : Nat), spot ≤ quoted → settlement_shortfall_blocks spot quoted max_bps = false := by
  intro spot quoted max_bps hle
  simp [settlement_shortfall_blocks, Nat.sub_eq_zero_of_le hle]

theorem settlement_shortfall_blocks_field_case : settlement_shortfall_blocks (3000) (2529) (500) = true := by decide

theorem settlement_shortfall_within_cap_does_not_block : settlement_shortfall_blocks (3000) (2950) (500) = false := by decide

/-- Dyadic chunk conservation: the sold chunk plus the re-queued remainder is
always exactly the original amount. -/
theorem dyadic_chunk_add_remainder : ∀ (amount divisor : Nat), 0 < divisor → dyadic_chunk amount divisor + dyadic_remainder amount divisor = amount := by
  intro amount divisor hpos
  have hle : amount / divisor ≤ amount := Nat.div_le_self amount divisor
  unfold dyadic_chunk dyadic_remainder
  omega

theorem dyadic_remainder_le_amount : ∀ (amount divisor : Nat), dyadic_remainder amount divisor ≤ amount := by
  intro amount divisor
  unfold dyadic_remainder
  exact Nat.sub_le _ _

/-- The dyadic probe order ½, ¼, ⅛ yields non-increasing chunks. -/
theorem dyadic_chunks_ordered : ∀ (amount : Nat), dyadic_chunk amount 8 ≤ dyadic_chunk amount 4 ∧ dyadic_chunk amount 4 ≤ dyadic_chunk amount 2 := by
  intro amount
  constructor
  · exact Nat.div_le_div_left (by omega : (4 : Nat) ≤ 8) (by omega : 0 < 4)
  · exact Nat.div_le_div_left (by omega : (2 : Nat) ≤ 4) (by omega : 0 < 2)

/-- The ⅛ dust floor makes progress on any amount at least 8 atomic units. -/
theorem dyadic_dust_floor_positive : ∀ (amount : Nat), 8 ≤ amount → 0 < dyadic_chunk amount 8 := by
  intro amount hge
  unfold dyadic_chunk
  omega

/-- A usable probe chunk strictly shrinks the sale and is non-zero. -/
theorem probe_chunk_usable_iff : ∀ (chunk amount previous : Nat), probe_chunk_usable chunk amount previous = (decide (0 < chunk) && decide (chunk < amount) && decide (chunk ≠ previous)) := by intro chunk amount previous; rfl

theorem probe_chunk_zero_not_usable : ∀ (amount previous : Nat), probe_chunk_usable (0) (amount) (previous) = false := by intro amount previous; simp [probe_chunk_usable]

theorem probe_chunk_full_amount_not_usable : ∀ (amount : Nat), probe_chunk_usable (amount) (amount) (0) = false := by intro amount; simp [probe_chunk_usable]

theorem budget_held_never_skips : ∀ (budget elapsed : Nat), (budget_skips (budget) (elapsed) (true)) = false := by intro budget elapsed; rfl

theorem budget_zero_is_off : ∀ (elapsed : Nat) (held : Bool), (budget_skips (0) (elapsed) (held)) = false := by intro elapsed held; simp [budget_skips]

theorem budget_elapsed_at_or_after_skips_new_pool : ∀ (budget elapsed : Nat), (budget_skips (budget) (elapsed) (false)) = (decide (0 < budget) && decide (budget ≤ elapsed)) := by intro budget elapsed; rfl

theorem halt_arms_on_real_loss : (halt_armed (true) (488) (350)) = true := by decide

theorem halt_quiet_at_threshold : (halt_armed (true) (350) (350)) = false := by decide

theorem halt_quiet_on_profit : ∀ (m : Nat), (halt_armed (false) (m) (350)) = false := by intro m; rfl

theorem halt_pre_baseline_never_halts : ∀ (n : Bool) (m t : Nat), (halt_armed_since (false) (n) (m) (t)) = false := by intro n m t; rfl

theorem halt_post_baseline_decides : ∀ (n : Bool) (m t : Nat), (halt_armed_since (true) (n) (m) (t)) = (halt_armed (n) (m) (t)) := by intro n m t; rfl

theorem halt_pre_baseline_loss_is_quiet : (halt_armed_since (false) (true) (488) (350)) = false := by decide

theorem halt_post_baseline_loss_arms : (halt_armed_since (true) (true) (488) (350)) = true := by decide

theorem break_even_30bps_at_71pct : (break_even_days (30) (7100)) = 1 := by decide

theorem break_even_60bps_at_71pct : (break_even_days (60) (7100)) = 3 := by decide

theorem break_even_60bps_at_450pct : (break_even_days (60) (45000)) = 0 := by decide

theorem break_even_hotter_pool_not_longer : (decide (((break_even_days (60) (45000))) ≤ ((break_even_days (60) (7100))))) = true := by decide

theorem entry_overhead_is_the_gap : (entry_overhead_c (3171) (2749)) = 422 := by decide

theorem entry_overhead_never_negative : (entry_overhead_c (2000) (2749)) = 0 := by decide

theorem ta_rebalance_absent_is_gain : (ta_gain_c (1011) (0) (0) (0) (0) (1000) (0) (10)) = 1 := by decide

theorem ta_rebalance_cost_flips_to_loss : (ta_loss_c (1011) (0) (0) (0) (0) (1000) (2) (10)) = 1 := by decide

theorem ta_pending_fees_flip_to_gain : (ta_gain_c (980) (0) (0) (30) (0) (1000) (0) (5)) = 5 := by decide

theorem ta_pending_rewards_flip_to_gain : (ta_gain_c (980) (0) (0) (0) (30) (1000) (0) (5)) = 5 := by decide

theorem ta_without_pending_is_loss : (ta_loss_c (980) (0) (0) (0) (0) (1000) (0) (5)) = 25 := by decide

theorem ta_claimed_fees_and_rewards_credit : (ta_gain_c (1000) (10) (2) (0) (0) (1000) (0) (0)) = 12 := by decide

theorem ta_flat_net_is_no_loss : (ta_loss_c (1000) (0) (0) (0) (0) (1000) (0) (0)) = 0 := by decide

theorem ta_loss_label_never_profit : ∀ (k : Bool), (decide (((ta_label (25) (k))) < (2))) = true := by decide

theorem ta_label_loss_is_losing : (ta_label (25) (true)) = 1 := by decide

theorem ta_label_zero_loss_is_profit : (ta_label (0) (true)) = 2 := by decide

theorem ta_label_unknown_is_unknown : (ta_label (25) (false)) = 0 := by decide

theorem ta_known_requires_mark : (ta_known (false) (true) (true) (true)) = false := by decide

theorem ta_known_requires_pending : (ta_known (true) (false) (true) (true)) = false := by decide

theorem ta_known_requires_overhead : (ta_known (true) (true) (false) (true)) = false := by decide

theorem ta_known_requires_net_amounts : (ta_known (true) (true) (true) (false)) = false := by decide

theorem ta_known_when_all_present : (ta_known (true) (true) (true) (true)) = true := by decide

theorem ta_nonnegative_zero_loss : (ta_nonnegative (true) (0)) = true := by decide

theorem ta_loss_is_never_nonnegative : ∀ (k : Bool), (ta_nonnegative (k) (25)) = false := by decide

theorem ta_gate_profit_passes : (ta_pnl_gate (true) (0)) = true := by decide

theorem ta_gate_loss_fails : ∀ (m : Nat), (ta_pnl_gate (true) (m + 1)) = false := by
  intro m
  rfl

theorem ta_gate_unknown_fails : ∀ (loss : Nat), (ta_pnl_gate (false) (loss)) = false := by
  intro loss
  rfl

theorem ta_hold_disabled_passes : (ta_hold_ok (0) (0)) = true := by decide

theorem ta_hold_at_floor_passes : (ta_hold_ok (3500) (3500)) = true := by decide

theorem ta_hold_below_floor_blocks : (ta_hold_ok (3499) (3500)) = false := by decide

theorem ta_rsi_strictly_above_trips : (ta_rsi_trips (91) (90)) = true := by decide

theorem ta_rsi_at_threshold_holds : (ta_rsi_trips (90) (90)) = false := by decide

theorem ta_rsi_threshold_100_never_trips : (ta_rsi_trips (100) (100)) = false := by decide

theorem ta_vote_all_gates_fire : (ta_vote (true) (true) (true) (true)) = true := by decide

theorem ta_vote_disabled_quiet : (ta_vote (false) (true) (true) (true)) = false := by decide

theorem ta_vote_hold_gate_quiet : (ta_vote (true) (false) (true) (true)) = false := by decide

theorem ta_vote_confluence_quiet : (ta_vote (true) (true) (false) (true)) = false := by decide

theorem ta_vote_pnl_gate_quiet : (ta_vote (true) (true) (true) (false)) = false := by decide

theorem floor_inclusive_at_boundary : (pool_admitted (5000) (5000)) = true := by decide

theorem floor_rejects_below : (pool_admitted (4999) (5000)) = false := by decide

theorem relaxed_floor_keeps_admitted_pool : (pool_admitted (6000) (300)) = true := by decide

theorem tightened_floor_drops_pool : (pool_admitted (6000) (7000)) = false := by decide

theorem capacity_bounded_by_top_k : (active_count (500) (40) (80)) = 40 := by decide

theorem capacity_bounded_by_max_pools : (active_count (500) (100) (80)) = 80 := by decide

theorem capacity_never_exceeds_universe : (active_count (7) (40) (80)) = 7 := by decide

theorem hold_break_even_exact : (break_even_hold_h (500) (4) (25)) = 80 := by decide

theorem hold_zero_cost_is_immediate : (break_even_hold_h (0) (4) (25)) = 0 := by decide

theorem hold_faster_fees_shorter : (decide (((break_even_hold_h (500) (4) (50))) ≤ ((break_even_hold_h (500) (4) (25))))) = true := by decide

theorem hold_bigger_cost_longer : (decide (((break_even_hold_h (2500) (4) (100))) ≤ ((break_even_hold_h (500) (4) (100))))) = false := by decide

theorem maturity_uses_measured_hold : (maturity_gate_s (1) (12) (true)) = 1 := by decide

theorem maturity_uses_measured_hold_even_when_long : (maturity_gate_s (264) (12) (true)) = 264 := by decide

theorem maturity_falls_back_when_unknown : (maturity_gate_s (0) (12) (false)) = 12 := by decide

theorem hard_floor_survives_low_evolution : (with_hard_floor (10) (120)) = 120 := by decide

theorem hard_floor_survives_high_evolution : (with_hard_floor (500) (120)) = 500 := by decide

theorem hard_floor_at_exact_boundary : (with_hard_floor (120) (120)) = 120 := by decide

theorem momentum_negative_never_credits : ∀ (m : Nat), (momentum_scaled (true) (m) (20) (50)) = 0 := by intro m; rfl

theorem momentum_zero_drift_quiet : (momentum_scaled (false) (0) (20) (50)) = 0 := by decide

theorem momentum_unknown_reference_quiet : (momentum_scaled (false) (20) (0) (50)) = 0 := by decide

theorem momentum_quarter_reference : (momentum_scaled (false) (5) (20) (200)) = 50 := by decide

theorem momentum_sub_unit_kept : (momentum_scaled (false) (2) (20) (50)) = 5 := by decide

theorem momentum_rounds_half_up : (momentum_scaled (false) (1) (20) (50)) = 3 := by decide

theorem momentum_rounds_down_below_half : (momentum_scaled (false) (1) (20) (10)) = 1 := by decide

theorem momentum_saturates_at_reference : (momentum_scaled (false) (20) (20) (50)) = 50 := by decide

theorem momentum_past_reference_saturates : (momentum_scaled (false) (500) (20) (50)) = 50 := by decide

theorem confidence_static_floor : (normal_conf_milli (0) (false) (0) (20) (50)) = 500 := by decide

theorem confidence_momentum_reaches_floor : (normal_conf_milli (2000) (false) (20) (20) (50)) = 650 := by decide

theorem confidence_sub_unit_momentum : (normal_conf_milli (1200) (false) (2) (20) (50)) = 565 := by decide

theorem confidence_rounds_half_up : (normal_conf_milli (1200) (false) (1) (20) (50)) = 563 := by decide

theorem confidence_combined_rounding : (normal_conf_milli (1250) (false) (1) (20) (50)) = 565 := by decide

theorem confidence_falling_no_lift : (normal_conf_milli (1200) (true) (40) (20) (50)) = 560 := by decide

theorem confidence_ceiling_pin : (normal_conf_milli (10000) (false) (0) (20) (50)) = 850 := by decide

theorem confidence_ceiling_holds_with_momentum : (normal_conf_milli (20000) (false) (20) (20) (50)) = 850 := by decide

theorem confidence_monotone_in_fee_il : (decide (((normal_conf_milli (1200) (false) (0) (20) (50))) ≤ ((normal_conf_milli (2400) (false) (0) (20) (50))))) = true := by decide

theorem candidate_happy_path : (candidate_gates (true) (2500) (1200) (true) (900) (800) (true) (600) (100000) (25000)) = true := by decide

theorem candidate_heuristic_never : (candidate_gates (true) (2500) (1200) (false) (900) (800) (true) (600) (100000) (25000)) = false := by decide

theorem candidate_ratio_at_1p5_fails : (candidate_gates (true) (1800) (1200) (true) (900) (800) (true) (600) (100000) (25000)) = false := by decide

theorem candidate_auth_at_floor_passes : (candidate_gates (true) (2500) (1200) (true) (800) (800) (true) (600) (100000) (25000)) = true := by decide

/-- One basis point under the floor fails: the comparison is inclusive at the
floor, not slack below it. -/
theorem candidate_auth_below_floor_fails : (candidate_gates (true) (2500) (1200) (true) (799) (800) (true) (600) (100000) (25000)) = false := by decide

/-- The floor is an operand: a 0.70 print passes a 0.70 floor (the operator's
knob addresses its own value) and fails the 0.80 floor. -/
theorem candidate_auth_operand_governs : (candidate_gates (true) (2500) (1200) (true) (700) (700) (true) (600) (100000) (25000)) = true := by decide

theorem candidate_unknown_fees_skip_ratio_leg : (candidate_gates (false) (0) (1200) (true) (900) (800) (true) (600) (100000) (25000)) = true := by decide

theorem known_conf_unknown_everything_is_base : (confidence_from_known (false) (0) (false) (0) (true) (0) (20) (50)) = 500 := by decide

theorem known_conf_vol_only_below_auth_floor : (confidence_from_known (true) (700) (false) (0) (true) (0) (20) (50)) = 600 := by decide

theorem known_conf_signals_sum : (confidence_from_known (true) (900) (true) (600) (false) (20) (20) (50)) = 785 := by decide

theorem known_conf_ceiling : (confidence_from_known (true) (1000) (true) (1000) (false) (20) (20) (50)) = 850 := by decide

theorem lane_conf_unmeasured_is_base : (lane_conf (false) (20000) (700) (100) (900)) = 700 := by decide

theorem lane_conf_measured_formula : (lane_conf (true) (1000) (700) (100) (900)) = 800 := by decide

theorem lane_conf_measured_cap : (lane_conf (true) (20000) (700) (100) (900)) = 900 := by decide

/-! ## Weighted entry score unknown-fee exclusion -/

theorem fee_score_term_unmeasured_is_zero : ∀ (ratio weight : Nat), (fee_score_term_milli (false) (ratio) (weight)) = 0 := by intro ratio weight; rfl

theorem fee_score_term_measured_scales : (fee_score_term_milli (true) (2500) (1000)) = 2500 := by decide

theorem fee_score_term_measured_caps_ratio_at_20 : ∀ (weight : Nat), (fee_score_term_milli (true) (20000) (weight)) = (fee_score_term_milli (true) (999999) (weight)) := by
  intro weight
  simp [fee_score_term_milli]

theorem fee_score_term_measured_monotone_ratio : ∀ (r1 r2 weight : Nat), r1 ≤ r2 → fee_score_term_milli (true) r1 weight ≤ fee_score_term_milli (true) r2 weight := by
  intro r1 r2 weight hle
  unfold fee_score_term_milli
  exact Nat.div_le_div_right (Nat.mul_le_mul_right weight (min_const_right_mono r1 r2 20000 hle))

theorem fee_score_term_measured_monotone_weight : ∀ (ratio w1 w2 : Nat), w1 ≤ w2 → fee_score_term_milli (true) ratio w1 ≤ fee_score_term_milli (true) ratio w2 := by
  intro ratio w1 w2 hle
  unfold fee_score_term_milli
  exact Nat.div_le_div_right (Nat.mul_le_mul_left (min ratio 20000) hle)

/-- A modeled/unmeasured fee ratio cannot shift the weighted score at all. -/
theorem weighted_score_unmeasured_ratio_never_shifts : ∀ (r1 r2 weight base : Nat), weighted_entry_score_milli (false) (r1) (weight) (base) = weighted_entry_score_milli (false) (r2) (weight) (base) := by
  intro r1 r2 weight base
  simp [weighted_entry_score_milli, fee_score_term_milli]

theorem weighted_score_unmeasured_is_base : ∀ (ratio weight base : Nat), weighted_entry_score_milli (false) (ratio) (weight) (base) = base := by
  intro ratio weight base
  simp [weighted_entry_score_milli, fee_score_term_milli]

theorem weighted_score_measured_adds_fee_term : ∀ (ratio weight base : Nat), weighted_entry_score_milli (true) (ratio) (weight) (base) = base + (min ratio 20000 * weight) / 1000 := by
  intro ratio weight base
  rfl

theorem equity_adds_net_banked : (equity_cents (10000) (500) (200)) = 10300 := by decide

theorem equity_fully_recompounded_is_mark : (equity_cents (10000) (300) (300)) = 10000 := by decide

theorem equity_never_below_mark : (equity_cents (10000) (100) (900)) = 10000 := by decide

theorem equity_peak_ratchets : (equity_peak_c (11000) (10300)) = 11000 := by decide

theorem equity_peak_takes_new_high : (equity_peak_c (11000) (11500)) = 11500 := by decide

theorem drawdown_ten_percent : (drawdown_milli (11000) (9900)) = 100 := by decide

theorem drawdown_milli_quantizes_down_to_threshold : (drawdown_milli (10000) (8996)) = 100 := by decide

theorem drawdown_at_peak_zero : (drawdown_milli (11000) (11000)) = 0 := by decide

theorem drawdown_above_peak_zero : (drawdown_milli (11000) (12000)) = 0 := by decide

theorem drawdown_zero_peak_zero : (drawdown_milli (0) (5000)) = 0 := by decide

theorem breach_count_increments : (next_breach_count (true) (1)) = 2 := by decide

theorem breach_count_resets_on_recovery : (next_breach_count (false) (3)) = 0 := by decide

theorem trailing_fires_when_confirmed : (trailing_fires (false) (150) (100) (2) (2)) = true := by decide

theorem trailing_single_breach_holds : (trailing_fires (false) (150) (100) (1) (2)) = false := by decide

theorem trailing_at_threshold_holds : (trailing_fires (false) (100) (100) (5) (2)) = false := by decide

theorem trailing_launch_exempt : (trailing_fires (true) (900) (100) (9) (2)) = false := by decide

theorem ta_maturity_floor_off_is_static : (ta_maturity_h (false) (9999) (10) (100) (12) (2)) = 2 := by decide

theorem ta_maturity_cliff_guard : (ta_maturity_h (true) (1) (500) (1) (12) (0)) = 12 := by decide

theorem ta_maturity_breakeven_at_cover : (ta_maturity_h (true) (100) (100) (6) (12) (0)) = 6 := by decide

theorem ta_maturity_breakeven_halves : (ta_maturity_h (true) (200) (100) (6) (12) (0)) = 3 := by decide

theorem ta_maturity_zero_age_fallback : (ta_maturity_h (true) (100) (100) (0) (12) (0)) = 12 := by decide

theorem ta_maturity_zero_roundtrip_fallback : (ta_maturity_h (true) (100) (0) (6) (12) (0)) = 12 := by decide

theorem ta_maturity_static_dominates : (ta_maturity_h (true) (200) (100) (6) (12) (24)) = 24 := by decide

theorem ta_maturity_uncovered_static_wins : (ta_maturity_h (true) (1) (500) (1) (12) (24)) = 24 := by decide

theorem ta_maturity_subhour_rounds_to_zero : (ta_maturity_h (true) (300) (100) (1) (12) (0)) = 0 := by decide

theorem ta_maturity_subcent_rounds_to_fallback : (ta_maturity_h (true) (0) (0) (6) (12) (0)) = 12 := by decide

theorem yield_regression_fires_below_half : (yield_regression_fires (4000) (10000) (500)) = true := by decide

theorem yield_regression_at_threshold_holds : (yield_regression_fires (5000) (10000) (500)) = false := by decide

theorem yield_regression_zero_entry_holds : (yield_regression_fires (100) (0) (500)) = false := by decide

theorem yield_regression_zero_current_holds : (yield_regression_fires (0) (10000) (500)) = false := by decide

theorem yield_regression_slight_decay_holds : (yield_regression_fires (9000) (10000) (500)) = false := by decide

theorem yield_regression_zero_pct_never_fires : (yield_regression_fires (100) (10000) (0)) = false := by decide

theorem expected_profit_unmeasurable_passes : (expected_profit_blocks (false) (0) (9999) (0)) = false := by decide

theorem expected_profit_zero_gross_blocks : (expected_profit_blocks (true) (0) (500) (0)) = true := by decide

theorem expected_profit_profitable_passes : (expected_profit_blocks (true) (1000) (100) (0)) = false := by decide

theorem expected_profit_frontier_blocks : (expected_profit_blocks (true) (600) (500) (100)) = true := by decide

theorem expected_profit_past_frontier_passes : (expected_profit_blocks (true) (601) (500) (100)) = false := by decide

theorem expected_profit_min_net_shifts_frontier : (expected_profit_blocks (true) (550) (500) (100)) = true := by decide

theorem volume_auth_fires_below_threshold : (volume_auth_fires (true) (650) (700)) = true := by decide

theorem volume_auth_at_threshold_holds : (volume_auth_fires (true) (700) (700)) = false := by decide

theorem volume_auth_unmeasured_never_fires : (volume_auth_fires (false) (0) (700)) = false := by decide

theorem volume_auth_fee_ceiling_default : (volume_auth_fee_rate_ceiling_bps (false) (200) (169)) = 200 := by decide

theorem volume_auth_fee_ceiling_configured_bin100 : (volume_auth_fee_rate_ceiling_bps (true) (200) (169)) = 469 := by decide

theorem volume_auth_fee_ceiling_floor : (volume_auth_fee_rate_ceiling_bps (true) (25) (0)) = 200 := by decide

theorem volume_auth_fee_solc_within_configured_band : (volume_auth_fee_rate_outlier (true) (319) (true) (200) (169)) = false := by decide

theorem volume_auth_fee_above_configured_band : (volume_auth_fee_rate_outlier (true) (470) (true) (200) (169)) = true := by decide

theorem volume_auth_fee_below_floor : (volume_auth_fee_rate_outlier (true) (1) (false) (0) (0)) = true := by decide

theorem volume_auth_fee_default_ceiling_outlier : (volume_auth_fee_rate_outlier (true) (201) (false) (0) (0)) = true := by decide

theorem volume_auth_fee_unmeasured_never_outlier : (volume_auth_fee_rate_outlier (false) (1000) (true) (200) (169)) = false := by decide

theorem pool_score_healthy_no_penalty : (pool_score_penalty_bps (true) (1000000) (1000) (50) (200) (true) (true) (168) (false) (0) (1000000)) = 10000 := by decide

theorem pool_score_solc_within_configured_band : (pool_score_penalty_bps (true) (2000000) (50) (319) (469) (true) (true) (720) (false) (0) (100000)) = 10000 := by decide

theorem pool_score_fee_above_configured_ceiling : (pool_score_penalty_bps (true) (2000000) (50) (470) (469) (true) (true) (720) (false) (0) (100000)) = 6000 := by decide

theorem pool_score_fee_unmeasured_never_penalized : (pool_score_penalty_bps (true) (2000000) (50) (9999) (200) (false) (true) (720) (false) (0) (100000)) = 10000 := by decide

theorem pool_score_thin_quota_tier : (pool_score_penalty_bps (true) (43) (4651162) (200) (200) (true) (true) (720) (false) (0) (200000)) = 2500 := by decide

theorem pool_score_thin_mid_tier : (pool_score_penalty_bps (true) (3000) (10) (50) (200) (true) (true) (720) (false) (0) (1000)) = 7500 := by decide

theorem pool_score_unknown_depth_never_thin : (pool_score_penalty_bps (false) (0) (0) (50) (200) (true) (false) (0) (false) (0) (0)) = 10000 := by decide

theorem pool_score_turnover_extreme_tier : (pool_score_penalty_bps (true) (1000000) (20000) (50) (200) (true) (true) (720) (false) (0) (20000000)) = 5000 := by decide

theorem pool_score_turnover_elevated_tier : (pool_score_penalty_bps (true) (1000000) (6000) (50) (200) (true) (true) (720) (false) (0) (6000000)) = 7500 := by decide

theorem pool_score_young_pool_tier : (pool_score_penalty_bps (true) (1000000) (1000) (50) (200) (true) (true) (0) (false) (0) (1000000)) = 7000 := by decide

theorem pool_score_day_old_tier : (pool_score_penalty_bps (true) (1000000) (1000) (50) (200) (true) (true) (12) (false) (0) (1000000)) = 8500 := by decide

theorem pool_score_insufficient_history_tier : (pool_score_penalty_bps (true) (1000000) (1000) (50) (200) (true) (true) (720) (true) (1) (1000000)) = 9000 := by decide

theorem pool_score_final_none_is_identity : (pool_score_final (7500) (10000)) = 7500 := by decide

theorem pool_score_final_thin_quota_quarters : (pool_score_final (7500) (2500)) = 1875 := by decide

theorem pool_score_final_clamps_at_100 : (pool_score_final (20000) (10000)) = 10000 := by decide

theorem pool_score_final_never_above_100 : ∀ (w p : Nat), pool_score_final w p ≤ 10000 := by
  intro w p
  unfold pool_score_final
  exact Nat.min_le_left _ _

theorem pool_score_penalty_never_above_none : ∀ (dk : Bool) (depth turn fee ceil : Nat) (meas ak : Bool) (age : Nat) (sp : Bool) (vs vol : Nat), pool_score_penalty_bps dk depth turn fee ceil meas ak age sp vs vol ≤ 10000 := by
  intro dk depth turn fee ceil meas ak age sp vs vol
  unfold pool_score_penalty_bps
  dsimp only
  apply Nat.le_trans (Nat.min_le_left _ _)
  apply Nat.le_trans (Nat.min_le_left _ _)
  split <;> (try split) <;> (try split) <;> omega

theorem lane_cap_zero_means_unlimited : (lane_cap_allows (99) (0)) = true := by decide

theorem lane_cap_below_allows : (lane_cap_allows (2) (3)) = true := by decide

theorem lane_cap_at_cap_blocks : (lane_cap_allows (3) (3)) = false := by decide

/-! ## AX-O: runner admission + risk halt/count/allocation gates -/

theorem runner_disabled_never_admits : ∀ (u d dk dn knife : Bool) (fneg : Bool), (runner_admitted (false) (u) (d) (60000) (50000) (dk) (dn) (20) (fneg) (8) (knife)) = false := by decide

theorem runner_not_admitted_never_admits : ∀ (e d dk dn knife : Bool) (fneg : Bool), (runner_admitted (e) (false) (d) (60000) (50000) (dk) (dn) (20) (fneg) (8) (knife)) = false := by decide

theorem runner_non_datapi_never_admits : ∀ (e u dk dn knife : Bool) (fneg : Bool), (runner_admitted (e) (u) (false) (60000) (50000) (dk) (dn) (20) (fneg) (8) (knife)) = false := by decide

theorem runner_unknown_drift_admits : (runner_admitted (true) (true) (true) (60000) (50000) (false) (true) (999) (true) (8) (false)) = true := by decide

theorem runner_unknown_drift_falling_knife_rejects : (runner_admitted (true) (true) (true) (60000) (50000) (false) (true) (999) (true) (8) (true)) = false := by decide

theorem falling_knife_requires_unknown_drift : ∀ (nm ck cn : Bool) (cm floor : Nat), (falling_knife_blocks (true) (nm) (ck) (cn) (cm) (floor)) = false := by intro nm ck cn cm floor; rfl

theorem falling_knife_drop_must_exceed_floor : ∀ (dk nm ck cn : Bool) (cm floor : Nat), (falling_knife_blocks (dk) (nm) (ck) (cn) (cm) (floor)) = ((!dk) && nm && ck && cn && decide (floor < cm)) := by intro dk nm ck cn cm floor; rfl

theorem runner_below_floor_drift_rejects : (runner_admitted (true) (true) (true) (60000) (50000) (true) (true) (20) (true) (8) (false)) = false := by decide

theorem runner_at_drift_floor_admits : (runner_admitted (true) (true) (true) (60000) (50000) (true) (true) (8) (true) (8) (false)) = true := by decide

theorem runner_apr_below_floor_rejects : (runner_admitted (true) (true) (true) (49999) (50000) (true) (false) (0) (true) (8) (false)) = false := by decide

theorem runner_apr_at_floor_admits : (runner_admitted (true) (true) (true) (50000) (50000) (true) (false) (0) (true) (8) (false)) = true := by decide

theorem runner_zero_apr_never_admits : (runner_admitted (true) (true) (true) (0) (0) (false) (false) (0) (false) (0) (false)) = false := by decide

theorem runner_minus_one_drift_rejects_at_zero_floor : (runner_admitted (true) (true) (true) (60000) (50000) (true) (true) (1) (false) (0) (false)) = false := by decide

theorem runner_zero_drift_admits_at_zero_floor : (runner_admitted (true) (true) (true) (60000) (50000) (true) (false) (0) (false) (0) (false)) = true := by decide

theorem runner_positive_drift_below_positive_floor_rejects : (runner_admitted (true) (true) (true) (60000) (50000) (true) (false) (5) (false) (8) (false)) = false := by decide

theorem runner_negative_drift_vs_positive_floor_rejects : (runner_admitted (true) (true) (true) (60000) (50000) (true) (true) (1) (false) (8) (false)) = false := by decide

theorem signed_ge_nonnegative_clears_negative_floor : (signed_ge (false) (0) (true) (8)) = true := by decide

/-! ## Runner `[net-bleed]` Model 1: in-range, observed, signed-negative only -/

theorem net_bleed_etchy_above_range_not_in_range :
    (net_bleed_in_range (-198) (-216) (-206)) = false := by decide

theorem net_bleed_in_range_inclusive :
    (net_bleed_in_range (-198) (-206) (-190)) = true ∧
    (net_bleed_in_range (-216) (-216) (-206)) = true ∧
    (net_bleed_in_range (-206) (-216) (-206)) = true := by decide

theorem net_bleed_above_range_never_fires :
    ∀ (candidate measured obs_ok tir_pos inputs_known signed_neg : Bool),
      (net_bleed_fires candidate measured
        (net_bleed_in_range (-198) (-216) (-206)) obs_ok tir_pos inputs_known signed_neg) = false := by decide

theorem net_bleed_below_range_never_fires :
    ∀ (candidate measured obs_ok tir_pos inputs_known signed_neg : Bool),
      (net_bleed_fires candidate measured
        (net_bleed_in_range (-220) (-216) (-206)) obs_ok tir_pos inputs_known signed_neg) = false := by decide

theorem net_bleed_requires_observation :
    ∀ (candidate measured in_range tir_pos inputs_known signed_neg : Bool),
      (net_bleed_fires candidate measured in_range (false) tir_pos inputs_known signed_neg) = false := by decide

theorem net_bleed_requires_positive_time_in_range :
    ∀ (candidate measured in_range obs_ok inputs_known signed_neg : Bool),
      (net_bleed_fires candidate measured in_range obs_ok (false) inputs_known signed_neg) = false := by decide

theorem net_bleed_unknown_quiet :
    ∀ (candidate measured in_range obs_ok tir_pos signed_neg : Bool),
      (net_bleed_fires candidate measured in_range obs_ok tir_pos (false) signed_neg) = false := by decide

theorem net_bleed_zero_net_quiet :
    (net_bleed_signed_negative 100 60 40) = false ∧
    (net_bleed_fires (true) (true) (net_bleed_in_range (-198) (-206) (-190))
      (true) (true) (true) (net_bleed_signed_negative 100 60 40)) = false := by decide

theorem net_bleed_genuine_in_range_bleed_fires :
    (net_bleed_signed_negative 50 60 40) = true ∧
    (net_bleed_fires (true) (true) (net_bleed_in_range (-198) (-206) (-190))
      (true) (true) (true) (net_bleed_signed_negative 50 60 40)) = true := by decide

theorem net_bleed_non_candidate_never_fires :
    ∀ (measured in_range obs_ok tir_pos inputs_known signed_neg : Bool),
      (net_bleed_fires (false) measured in_range obs_ok tir_pos inputs_known signed_neg) = false := by decide

theorem halt_blocks_enter_only : ∀ (h : Bool), (halt_blocks_enter (true) (h)) = h := by decide

theorem halt_never_blocks_non_enter : ∀ (h : Bool), (halt_blocks_enter (false) (h)) = false := by decide

theorem halt_exit_never_blocked : (halt_blocks_enter (false) (true)) = false := by decide

theorem halt_inactive_never_blocks : ∀ (e : Bool), (halt_blocks_enter (e) (false)) = false := by decide

theorem pool_count_non_enter_never_blocks : ∀ (o m : Nat), (pool_count_blocks_enter (false) (true) (o) (m)) = false := by intro o m; rfl

theorem pool_count_missing_pool_never_blocks : ∀ (o m : Nat), (pool_count_blocks_enter (true) (false) (o) (m)) = false := by intro o m; rfl

theorem pool_count_at_cap_blocks : (pool_count_blocks_enter (true) (true) (2) (2)) = true := by decide

theorem pool_count_below_cap_passes : (pool_count_blocks_enter (true) (true) (1) (2)) = false := by decide

theorem pool_count_zero_cap_blocks_all : (pool_count_blocks_enter (true) (true) (0) (0)) = true := by decide

theorem alloc_within_headroom_approves : (alloc_approved_c (1) (2) (1) (5) (true) (30000) (400000) (100000)) = true := by decide

theorem alloc_within_headroom_unchanged : (alloc_adjusted_c (1) (2) (1) (5) (true) (30000) (400000) (100000)) = 30000 := by decide

theorem alloc_above_headroom_caps_to_headroom : (alloc_adjusted_c (1) (2) (1) (5) (true) (100000) (400000) (350000)) = 50000 := by decide

theorem alloc_above_headroom_still_approves : (alloc_approved_c (1) (2) (1) (5) (true) (100000) (400000) (350000)) = true := by decide

theorem alloc_zero_headroom_rejects : (alloc_approved_c (1) (2) (1) (5) (true) (50000) (400000) (400000)) = false := by decide

theorem alloc_zero_headroom_adjusts_zero : (alloc_adjusted_c (1) (2) (1) (5) (true) (50000) (400000) (400000)) = 0 := by decide

theorem alloc_zero_proposed_rejects : (alloc_approved_c (0) (2) (0) (5) (true) (0) (400000) (0)) = false := by decide

theorem alloc_exposure_above_cap_rejects : (alloc_approved_c (1) (2) (1) (5) (true) (50000) (400000) (450000)) = false := by decide

theorem alloc_per_pool_count_cap_rejects : (alloc_approved_c (2) (2) (2) (5) (true) (50000) (400000) (100000)) = false := by decide

theorem alloc_total_count_cap_rejects : (alloc_approved_c (1) (2) (5) (5) (true) (50000) (400000) (100000)) = false := by decide

theorem alloc_nonfinite_rejects : (alloc_approved_c (0) (2) (0) (5) (false) (50000) (400000) (0)) = false := by decide

theorem alloc_reject_adjusts_zero : (alloc_adjusted_c (2) (2) (2) (5) (true) (50000) (400000) (100000)) = 0 := by decide

/-- Direct `alloc_headroom_c` correctness (B5): headroom is the saturating
difference `max(0, cap − exposure)` — TS `Math.max(perPoolCapUsd −
existingPoolExposureUsd, 0)` (risk-service.ts) / `compoundAllocationHeadroomUsd`
(fee-capture.ts). The composite `alloc_*` laws above only exercised it
indirectly through approved/adjusted verdicts. -/
theorem alloc_headroom_eq_saturating_sub :
    ∀ (cap exposure : Nat), alloc_headroom_c cap exposure = cap - exposure := by
  intro cap exposure
  rfl

theorem alloc_headroom_zero_when_filled :
    ∀ (cap exposure : Nat), cap ≤ exposure → alloc_headroom_c cap exposure = 0 := by
  intro cap exposure h
  unfold alloc_headroom_c
  omega

theorem alloc_headroom_add_exposure_when_under :
    ∀ (cap exposure : Nat), exposure ≤ cap →
      alloc_headroom_c cap exposure + exposure = cap := by
  intro cap exposure h
  unfold alloc_headroom_c
  omega

theorem alloc_headroom_positive_when_under :
    ∀ (cap exposure : Nat), exposure < cap → 0 < alloc_headroom_c cap exposure := by
  intro cap exposure h
  unfold alloc_headroom_c
  omega

theorem alloc_headroom_le_cap :
    ∀ (cap exposure : Nat), alloc_headroom_c cap exposure ≤ cap := by
  intro cap exposure
  unfold alloc_headroom_c
  omega

theorem alloc_headroom_zero_cap :
    ∀ (exposure : Nat), alloc_headroom_c 0 exposure = 0 := by
  intro exposure
  unfold alloc_headroom_c
  omega

theorem alloc_headroom_mono_cap :
    ∀ (cap_lo cap_hi exposure : Nat), cap_lo ≤ cap_hi →
      alloc_headroom_c cap_lo exposure ≤ alloc_headroom_c cap_hi exposure := by
  intro cap_lo cap_hi exposure h
  unfold alloc_headroom_c
  omega

theorem alloc_headroom_antitone_exposure :
    ∀ (cap exposure_lo exposure_hi : Nat), exposure_lo ≤ exposure_hi →
      alloc_headroom_c cap exposure_hi ≤ alloc_headroom_c cap exposure_lo := by
  intro cap exposure_lo exposure_hi h
  unfold alloc_headroom_c
  omega

/-! ## AX-P: risk gate 6 position-size verdict -/

theorem size_gate_non_applicable_passes : ∀ (f : Bool) (s fl c e : Nat), (size_gate_c (false) (f) (s) (fl) (c) (e)) = 0 := by intro f s fl c e; rfl

theorem size_gate_non_applicable_adjusted_is_size : ∀ (f : Bool) (s fl c e : Nat), (size_gate_adjusted_c (false) (f) (s) (fl) (c) (e)) = s := by intro f s fl c e; rfl

theorem size_gate_floor_below_rejects : (size_gate_c (true) (true) (999) (1000) (400000) (0)) = 2 := by decide

theorem size_gate_zero_size_below_floor_rejects : (size_gate_c (true) (true) (0) (1000) (400000) (0)) = 2 := by decide

theorem size_gate_floor_before_finite_rejects : ∀ (c e : Nat), (size_gate_c (true) (false) (500) (1000) (c) (e)) = 2 := by intro c e; rfl

theorem size_gate_floor_at_boundary_unchanged : (size_gate_c (true) (true) (1000) (1000) (400000) (0)) = 0 := by decide

theorem size_gate_nonfinite_rejects : (size_gate_c (true) (false) (50000) (1000) (400000) (0)) = 2 := by decide

theorem size_gate_nonfinite_at_floor_rejects : ∀ (c e : Nat), (size_gate_c (true) (false) (1000) (1000) (c) (e)) = 2 := by intro c e; rfl

theorem size_gate_within_headroom_unchanged : (size_gate_c (true) (true) (50000) (1000) (400000) (100000)) = 0 := by decide

theorem size_gate_at_headroom_unchanged : (size_gate_c (true) (true) (50000) (1000) (400000) (350000)) = 0 := by decide

theorem size_gate_at_cap_unchanged : (size_gate_c (true) (true) (400000) (1000) (400000) (0)) = 0 := by decide

theorem size_gate_zero_size_zero_floor_rejects : (size_gate_c (true) (true) (0) (0) (400000) (400000)) = 2 := by decide

theorem size_gate_positive_at_zero_headroom_rejects : (size_gate_c (true) (true) (50000) (0) (400000) (400000)) = 2 := by decide

theorem size_gate_above_headroom_adjusts : (size_gate_c (true) (true) (600000) (1000) (400000) (0)) = 1 := by decide

theorem size_gate_adjusted_at_floor_approves : (size_gate_c (true) (true) (100000) (1000) (400000) (399000)) = 1 := by decide

theorem size_gate_dust_clamp_rejects : (size_gate_c (true) (true) (10000) (1000) (400000) (399500)) = 2 := by decide

theorem size_gate_zero_headroom_rejects : (size_gate_c (true) (true) (50000) (1000) (400000) (400000)) = 2 := by decide

theorem size_gate_overfilled_headroom_rejects : (size_gate_c (true) (true) (50000) (1000) (400000) (450000)) = 2 := by decide

theorem size_gate_reject_adjusts_zero : (size_gate_adjusted_c (true) (true) (10000) (1000) (400000) (399500)) = 0 := by decide

theorem size_gate_unchanged_adjusted_is_size : (size_gate_adjusted_c (true) (true) (50000) (1000) (400000) (350000)) = 50000 := by decide

theorem size_gate_adjusted_is_headroom : (size_gate_adjusted_c (true) (true) (600000) (1000) (400000) (0)) = 400000 := by decide

theorem size_gate_adjusted_at_floor_is_floor : (size_gate_adjusted_c (true) (true) (100000) (1000) (400000) (399000)) = 1000 := by decide

/-! ## Supervised-proposal hold -/

theorem supervised_hold_exit_never : ∀ (m : ProposalMode) (a : Bool), (supervisedHold (m) (a) (Action.EXIT)) = false := by intro m a; cases m <;> cases a <;> rfl

theorem supervised_hold_hold_never : ∀ (m : ProposalMode) (a : Bool), (supervisedHold (m) (a) (Action.HOLD)) = false := by intro m a; cases m <;> cases a <;> rfl

theorem supervised_hold_autonomous_never : ∀ (a : Bool) (act : Action), (supervisedHold (ProposalMode.autonomous) (a) (act)) = false := by intro a act; cases a <;> cases act <;> rfl

theorem supervised_hold_enter_held_without_approval : (supervisedHold (ProposalMode.supervised) (false) (Action.ENTER)) = true := by decide

theorem supervised_hold_rebalance_held_without_approval : (supervisedHold (ProposalMode.supervised) (false) (Action.REBALANCE)) = true := by decide

theorem supervised_hold_supervised_approved_never : ∀ (act : Action), (supervisedHold (ProposalMode.supervised) (true) (act)) = false := by intro act; cases act <;> rfl
/-! ## AX-X: winner/dip scale-in triggers + consecutive-loss breaker -/

theorem winner_scale_requires_equity : ∀ (ak ck : Bool) (s ms a c n d : Nat), (winner_scale_fires (false) (ak) (ck) (s) (ms) (a) (c) (n) (d)) = false := by intro ak ck s ms a c n d; rfl

theorem winner_scale_requires_anchor_known : ∀ (eq ck : Bool) (s ms a c n d : Nat), (winner_scale_fires (eq) (false) (ck) (s) (ms) (a) (c) (n) (d)) = false := by intro eq ck s ms a c n d; simp [winner_scale_fires]

theorem winner_scale_requires_current_known : ∀ (eq ak : Bool) (s ms a c n d : Nat), (winner_scale_fires (eq) (ak) (false) (s) (ms) (a) (c) (n) (d)) = false := by intro eq ak s ms a c n d; simp [winner_scale_fires]

theorem winner_scale_max_steps_blocks : ∀ (eq ak ck : Bool) (a c n d : Nat), (winner_scale_fires (eq) (ak) (ck) (3) (3) (a) (c) (n) (d)) = false := by intro eq ak ck a c n d; simp [winner_scale_fires]

theorem winner_scale_bool_gate_exhaustive : ∀ (eq ak ck : Bool), (winner_scale_fires (eq) (ak) (ck) (0) (3) (100) (105) (5) (100)) = ((eq) && (ak) && (ck)) := by decide

theorem winner_scale_at_step_fires : (winner_scale_fires (true) (true) (true) (0) (3) (100) (105) (5) (100)) = true := by decide

theorem winner_scale_below_step_quiet : (winner_scale_fires (true) (true) (true) (0) (3) (100) (104) (5) (100)) = false := by decide

theorem winner_scale_above_step_fires : (winner_scale_fires (true) (true) (true) (0) (3) (100) (106) (5) (100)) = true := by decide

theorem winner_scale_last_allowed_step_fires : (winner_scale_fires (true) (true) (true) (2) (3) (100) (120) (5) (100)) = true := by decide

theorem winner_scale_drop_never_fires : (winner_scale_fires (true) (true) (true) (0) (3) (100) (94) (5) (100)) = false := by decide

theorem winner_scale_zero_step_at_anchor_fires : (winner_scale_fires (true) (true) (true) (0) (3) (100) (100) (0) (100)) = true := by decide

theorem winner_scale_zero_step_below_anchor_quiet : (winner_scale_fires (true) (true) (true) (0) (3) (100) (99) (0) (100)) = false := by decide

theorem dip_scale_requires_anchor_known : ∀ (ck : Bool) (s ms a c n d : Nat), (dip_scale_fires (false) (ck) (s) (ms) (a) (c) (n) (d)) = false := by intro ck s ms a c n d; rfl

theorem dip_scale_requires_current_known : ∀ (ak : Bool) (s ms a c n d : Nat), (dip_scale_fires (ak) (false) (s) (ms) (a) (c) (n) (d)) = false := by intro ak s ms a c n d; simp [dip_scale_fires]

theorem dip_scale_max_steps_blocks : ∀ (ak ck : Bool) (a c n d : Nat), (dip_scale_fires (ak) (ck) (3) (3) (a) (c) (n) (d)) = false := by intro ak ck a c n d; simp [dip_scale_fires]

theorem dip_scale_bool_gate_exhaustive : ∀ (ak ck : Bool), (dip_scale_fires (ak) (ck) (0) (3) (100) (95) (5) (100)) = ((ak) && (ck)) := by decide

theorem dip_scale_at_step_fires : (dip_scale_fires (true) (true) (0) (3) (100) (95) (5) (100)) = true := by decide

theorem dip_scale_below_step_quiet : (dip_scale_fires (true) (true) (0) (3) (100) (96) (5) (100)) = false := by decide

theorem dip_scale_rise_never_fires : (dip_scale_fires (true) (true) (0) (3) (100) (106) (5) (100)) = false := by decide

theorem dip_scale_zero_step_at_anchor_fires : (dip_scale_fires (true) (true) (0) (3) (100) (100) (0) (100)) = true := by decide

theorem dip_scale_zero_step_above_anchor_quiet : (dip_scale_fires (true) (true) (0) (3) (100) (101) (0) (100)) = false := by decide

theorem runner_provenance_requires_mode : ∀ (l m : Bool), (runner_provenance (false) (l) (m)) = false := by decide

theorem runner_provenance_requires_launch : ∀ (e m : Bool), (runner_provenance (e) (false) (m)) = false := by decide

theorem runner_provenance_requires_managed : ∀ (e l : Bool), (runner_provenance (e) (l) (false)) = false := by decide

theorem runner_provenance_all_gates_admit : (runner_provenance (true) (true) (true)) = true := by decide

theorem scale_in_below_band_is_below : (scale_in_band_side_c (4872) (4882) (5000)) = 0 := by decide

theorem scale_in_above_band_is_above : (scale_in_band_side_c (5010) (5020) (5000)) = 1 := by decide

theorem scale_in_straddling_band_is_straddling : (scale_in_band_side_c (4999) (5001) (5000)) = 2 := by decide

theorem scale_in_upper_edge_touching_is_y_only : (scale_in_band_side_c (4990) (5000) (5000)) = 0 := by decide

theorem scale_in_lower_edge_touching_is_straddling : (scale_in_band_side_c (5000) (5010) (5000)) = 2 := by decide

theorem scale_in_below_funds_y_only : ∀ (top : Nat), (scale_in_topup_x_c (0) (top)) = 0 ∧ (scale_in_topup_y_c (0) (top)) = top := by intro top; exact ⟨rfl, rfl⟩

theorem scale_in_above_funds_x_only : ∀ (top : Nat), (scale_in_topup_x_c (1) (top)) = top ∧ (scale_in_topup_y_c (1) (top)) = 0 := by intro top; exact ⟨rfl, rfl⟩

theorem scale_in_straddling_splits_evenly : ∀ (top : Nat), (scale_in_topup_x_c (2) (top)) = top / 2 ∧ (scale_in_topup_y_c (2) (top)) = top - top / 2 := by intro top; exact ⟨rfl, rfl⟩

theorem scale_in_below_legs_sum_to_top : ∀ (top : Nat), (scale_in_topup_x_c (0) (top)) + (scale_in_topup_y_c (0) (top)) = top := by intro top; simp only [scale_in_topup_x_c, scale_in_topup_y_c]; omega

theorem scale_in_above_legs_sum_to_top : ∀ (top : Nat), (scale_in_topup_x_c (1) (top)) + (scale_in_topup_y_c (1) (top)) = top := by intro top; simp only [scale_in_topup_x_c, scale_in_topup_y_c]; omega

theorem scale_in_straddling_legs_sum_to_top : ∀ (top : Nat), (scale_in_topup_x_c (2) (top)) + (scale_in_topup_y_c (2) (top)) = top := by intro top; simp only [scale_in_topup_x_c, scale_in_topup_y_c]; omega

/-- Independent recursive reference streak: skip unknowns (0), count losses
(1), stop at the first priced non-loss. Deliberately NOT the kernel's
filter+takeWhile formulation, so the exhaustive check below cross-validates
two implementations of the same TS semantics. -/
def axx_ref_streak : List Nat → Nat
  | [] => 0
  | 0 :: r => axx_ref_streak r
  | 1 :: r => axx_ref_streak r + 1
  | _ :: _ => 0

/-- All 27 length-3 observation sequences over {unknown, loss, non-loss}. -/
def axx_all_seqs3 : List (List Nat) :=
  [0, 1, 2].flatMap fun a => [0, 1, 2].flatMap fun b => [0, 1, 2].map fun c => [a, b, c]

theorem consec_all_seqs3_count : (axx_all_seqs3.length) = 27 := by decide

theorem consec_streak_matches_reference_exhaustive : (axx_all_seqs3.all fun s => decide ((consec_streak (s)) = (axx_ref_streak (s)))) = true := by decide

theorem consec_trip_matches_reference_exhaustive : (axx_all_seqs3.all fun s => [0, 1, 2, 3, 4].all fun m => (consec_trip (m) (s)) == (decide (0 < m) && decide (m ≤ axx_ref_streak (s)))) = true := by decide

theorem consec_unknown_neither_counts_nor_breaks : ∀ (r : List Nat), (consec_streak (0 :: r)) = (consec_streak (r)) := by intro r; rfl

theorem consec_nonloss_resets_streak : ∀ (r : List Nat), (consec_streak (2 :: r)) = 0 := by intro r; simp [consec_streak]

theorem consec_trip_off_at_zero : ∀ (obs : List Nat), (consec_trip (0) (obs)) = false := by intro obs; simp [consec_trip]

theorem consec_trip_iff_streak_reaches_max : ∀ (m : Nat) (obs : List Nat), (consec_trip (m) (obs)) = (decide (0 < m) && decide (m ≤ consec_streak (obs))) := by intro m obs; rfl

theorem consec_streak_nulls_interspersed : (consec_streak [1, 0, 1, 0, 1]) = 3 := by decide

theorem consec_trip_nulls_interspersed : (consec_trip (3) [1, 0, 1, 0, 1]) = true := by decide

theorem consec_win_resets_streak : (consec_streak [1, 2, 1, 1]) = 1 := by decide

theorem consec_flat_resets_streak : (consec_streak [1, 1, 2, 1]) = 2 := by decide

theorem consec_newest_win_zero_streak : (consec_streak [2, 1, 1, 1]) = 0 := by decide

theorem consec_trip_at_exact_max : (consec_trip (3) [1, 1, 1]) = true := by decide

theorem consec_trip_below_max_quiet : (consec_trip (3) [1, 1]) = false := by decide

theorem consec_trip_empty_quiet : (consec_trip (1) []) = false := by decide

theorem consec_streak_empty_zero : (consec_streak []) = 0 := by decide

/-! ## Exit cooldown + OOR escalation counter -/

theorem cooldown_oor_before_threshold_static : ∀ (existing oor_ms repeat_ms max_exits min_ms high low density : Nat) (en k : Bool),
    existing + 1 < max_exits →
    cooldown_ms (true) existing oor_ms repeat_ms max_exits en k density min_ms high low = oor_ms := by
  intro existing oor_ms repeat_ms max_exits min_ms high low density en k hlt
  have hnot : ¬ (max_exits ≤ existing + 1) := by omega
  simp [cooldown_ms, hnot]

theorem cooldown_oor_at_threshold_repeat : ∀ (existing oor_ms repeat_ms max_exits : Nat), max_exits ≤ existing + 1 →
    cooldown_ms (true) existing oor_ms repeat_ms max_exits false false 0 0 0 0 = repeat_ms := by
  intro existing oor_ms repeat_ms max_exits hge
  simp [cooldown_ms, hge]

theorem cooldown_oor_never_uses_density : ∀ (existing oor_ms repeat_ms max_exits d1 d2 min_ms high low : Nat) (en k1 k2 : Bool),
    cooldown_ms (true) existing oor_ms repeat_ms max_exits en k1 d1 min_ms high low =
    cooldown_ms (true) existing oor_ms repeat_ms max_exits en k2 d2 min_ms high low := by
  intro existing oor_ms repeat_ms max_exits d1 d2 min_ms high low en k1 k2
  by_cases h : max_exits ≤ existing + 1
  · simp [cooldown_ms, h]
  · simp [cooldown_ms, h]

theorem cooldown_low_yield_disabled_static : ∀ (density oor_ms min_ms high low : Nat) (k : Bool),
    cooldown_low_yield_ms (false) (k) density oor_ms min_ms high low = oor_ms := by
  intro density oor_ms min_ms high low k
  simp [cooldown_low_yield_ms]

theorem cooldown_low_yield_unknown_static : ∀ (density oor_ms min_ms high low : Nat) (en : Bool),
    cooldown_low_yield_ms (en) (false) density oor_ms min_ms high low = oor_ms := by
  intro density oor_ms min_ms high low en
  cases en <;> simp [cooldown_low_yield_ms]

theorem cooldown_low_yield_inverted_band_static : ∀ (density oor_ms min_ms high low : Nat),
    high ≤ low →
    cooldown_low_yield_ms (true) (true) density oor_ms min_ms high low = oor_ms := by
  intro density oor_ms min_ms high low hle
  simp [cooldown_low_yield_ms, hle]

theorem cooldown_low_yield_floor_not_below_static : ∀ (density oor_ms min_ms high low : Nat),
    high > low → oor_ms ≤ min_ms →
    cooldown_low_yield_ms (true) (true) density oor_ms min_ms high low = oor_ms := by
  intro density oor_ms min_ms high low hgt hle
  have hnot : ¬ (high ≤ low) := by omega
  simp [cooldown_low_yield_ms, hnot, hle]

theorem cooldown_low_yield_high_density_floor : ∀ (oor_ms min_ms high low : Nat),
    high > low → min_ms < oor_ms →
    cooldown_low_yield_ms (true) (true) high oor_ms min_ms high low = min_ms := by
  intro oor_ms min_ms high low hgt hmin
  have hnot : ¬ (high ≤ low) := by omega
  have hnmin : ¬ (oor_ms ≤ min_ms) := by omega
  simp [cooldown_low_yield_ms, hnot, hnmin]

theorem cooldown_low_yield_low_density_static : ∀ (density oor_ms min_ms high low : Nat),
    high > low → min_ms < oor_ms → density ≤ low →
    cooldown_low_yield_ms (true) (true) density oor_ms min_ms high low = oor_ms := by
  intro density oor_ms min_ms high low hgt hmin hlow
  have hnot : ¬ (high ≤ low) := by omega
  have hnmin : ¬ (oor_ms ≤ min_ms) := by omega
  have hnd : ¬ (high ≤ density) := by omega
  simp [cooldown_low_yield_ms, hnot, hnmin, hnd, hlow]

/-- Mid-band interpolation floors exactly: density half-way through the band
gives half-way between the static and floor durations on exact vectors. -/
theorem cooldown_low_yield_midpoint_concrete :
    cooldown_low_yield_ms (true) (true) 2750 (14400000) (3600000) 5000 500 = 9000000 := by decide

theorem cooldown_low_yield_quarter_concrete :
    cooldown_low_yield_ms (true) (true) 1625 (14400000) (3600000) 5000 500 = 11700000 := by decide

/-- Under a valid band, the low-yield cooldown always lies within
`[min_ms, oor_ms]`. -/
theorem cooldown_low_yield_respects_bounds : ∀ (density oor_ms min_ms high low : Nat),
    high > low → min_ms < oor_ms →
    min_ms ≤ cooldown_low_yield_ms (true) (true) density oor_ms min_ms high low ∧
      cooldown_low_yield_ms (true) (true) density oor_ms min_ms high low ≤ oor_ms := by
  intro density oor_ms min_ms high low hgt hmin
  have hband : ¬ (high ≤ low) := by omega
  have hnmin : ¬ (oor_ms ≤ min_ms) := by omega
  by_cases hd : high ≤ density
  · simp [cooldown_low_yield_ms, hband, hnmin, hd]
    omega
  · by_cases hdl : density ≤ low
    · simp [cooldown_low_yield_ms, hband, hnmin, hd, hdl]
      omega
    · have hformula : cooldown_low_yield_ms (true) (true) density oor_ms min_ms high low =
          oor_ms - ((density - low) * (oor_ms - min_ms)) / (high - low) := by
        simp [cooldown_low_yield_ms, hband, hnmin, hd, hdl]
      rw [hformula]
      have hdle : density - low ≤ high - low := by omega
      have hpos : 0 < high - low := by omega
      have hnum : (density - low) * (oor_ms - min_ms) ≤ (high - low) * (oor_ms - min_ms) :=
        Nat.mul_le_mul_right (oor_ms - min_ms) hdle
      have hdiv : ((density - low) * (oor_ms - min_ms)) / (high - low) ≤ oor_ms - min_ms := by
        have h1 := Nat.div_le_div_right (c := high - low) hnum
        have h2 : ((high - low) * (oor_ms - min_ms)) / (high - low) = oor_ms - min_ms :=
          Nat.mul_div_cancel_left (oor_ms - min_ms) hpos
        omega
      constructor
      · have hspan : min_ms + (oor_ms - min_ms) = oor_ms := by omega
        omega
      · exact Nat.sub_le _ _

/-- Monotone density band: higher measured fee density never lengthens the
low-yield cooldown (all inputs integer, floor division). -/
theorem cooldown_low_yield_monotone_density : ∀ (d1 d2 oor_ms min_ms high low : Nat),
    d1 ≤ d2 →
    cooldown_low_yield_ms (true) (true) d2 oor_ms min_ms high low ≤
      cooldown_low_yield_ms (true) (true) d1 oor_ms min_ms high low := by
  intro d1 d2 oor_ms min_ms high low hle
  by_cases hguard : high ≤ low ∨ oor_ms ≤ min_ms
  · have h1 : cooldown_low_yield_ms (true) (true) d1 oor_ms min_ms high low = oor_ms := by
      simp [cooldown_low_yield_ms, hguard]
    have h2 : cooldown_low_yield_ms (true) (true) d2 oor_ms min_ms high low = oor_ms := by
      simp [cooldown_low_yield_ms, hguard]
    rw [h1, h2]
    exact Nat.le_refl _
  · have hnotband : ¬ (high ≤ low) := fun h => hguard (Or.inl h)
    have hnmin : ¬ (oor_ms ≤ min_ms) := fun h => hguard (Or.inr h)
    have hlowlt : low < high := by omega
    have hmint : min_ms < oor_ms := by omega
    have hb1 := cooldown_low_yield_respects_bounds d1 oor_ms min_ms high low hlowlt hmint
    have hb2 := cooldown_low_yield_respects_bounds d2 oor_ms min_ms high low hlowlt hmint
    by_cases h2h : high ≤ d2
    · have hd2 : cooldown_low_yield_ms (true) (true) d2 oor_ms min_ms high low = min_ms := by
        simp [cooldown_low_yield_ms, hnotband, hnmin, h2h]
      rw [hd2]
      exact hb1.1
    · by_cases h2l : d2 ≤ low
      · have h1l : d1 ≤ low := by omega
        have hd1 : cooldown_low_yield_ms (true) (true) d1 oor_ms min_ms high low = oor_ms := by
          have hnd1 : ¬ (high ≤ d1) := by omega
          simp [cooldown_low_yield_ms, hnotband, hnmin, hnd1, h1l]
        have hd2 : cooldown_low_yield_ms (true) (true) d2 oor_ms min_ms high low = oor_ms := by
          have hnd2 : ¬ (high ≤ d2) := h2h
          simp [cooldown_low_yield_ms, hnotband, hnmin, hnd2, h2l]
        rw [hd1, hd2]
        exact Nat.le_refl _
      · -- d2 interpolates: low < d2 < high
        by_cases h1h : high ≤ d1
        · omega
        · by_cases h1l : d1 ≤ low
          · have hd1 : cooldown_low_yield_ms (true) (true) d1 oor_ms min_ms high low = oor_ms := by
              simp [cooldown_low_yield_ms, hnotband, hnmin, h1h, h1l]
            rw [hd1]
            exact hb2.2
          · have hd1 : cooldown_low_yield_ms (true) (true) d1 oor_ms min_ms high low =
                oor_ms - ((d1 - low) * (oor_ms - min_ms)) / (high - low) := by
              simp [cooldown_low_yield_ms, hnotband, hnmin, h1h, h1l]
            have hd2 : cooldown_low_yield_ms (true) (true) d2 oor_ms min_ms high low =
                oor_ms - ((d2 - low) * (oor_ms - min_ms)) / (high - low) := by
              simp [cooldown_low_yield_ms, hnotband, hnmin, h2h, h2l]
            rw [hd1, hd2]
            have hnum : (d1 - low) * (oor_ms - min_ms) ≤ (d2 - low) * (oor_ms - min_ms) :=
              Nat.mul_le_mul_right (oor_ms - min_ms) (Nat.sub_le_sub_right hle low)
            have hdiv : ((d1 - low) * (oor_ms - min_ms)) / (high - low) ≤
                  ((d2 - low) * (oor_ms - min_ms)) / (high - low) :=
              Nat.div_le_div_right hnum
            exact Nat.sub_le_sub_left hdiv oor_ms

theorem next_oor_exit_count_increments : ∀ (existing : Nat), next_oor_exit_count (true) existing = existing + 1 := by intro existing; rfl

theorem next_oor_exit_count_low_yield_preserves : ∀ (existing : Nat), next_oor_exit_count (false) existing = existing := by intro existing; rfl

theorem cooldown_min_reentry_floor_ge_trigger : ∀ (trigger_ms min_reentry_ms : Nat),
    trigger_ms ≤ cooldown_min_reentry_floor trigger_ms min_reentry_ms := by
  intro trigger_ms min_reentry_ms
  exact Nat.le_max_left trigger_ms min_reentry_ms

theorem cooldown_min_reentry_floor_ge_min_reentry : ∀ (trigger_ms min_reentry_ms : Nat),
    min_reentry_ms ≤ cooldown_min_reentry_floor trigger_ms min_reentry_ms := by
  intro trigger_ms min_reentry_ms
  exact Nat.le_max_right trigger_ms min_reentry_ms

theorem cooldown_min_reentry_floor_keeps_longer_trigger : ∀ (trigger_ms min_reentry_ms : Nat),
    min_reentry_ms ≤ trigger_ms →
      cooldown_min_reentry_floor trigger_ms min_reentry_ms = trigger_ms := by
  intro trigger_ms min_reentry_ms hle
  exact Nat.max_eq_left hle

theorem cooldown_min_reentry_floor_raises_short_trigger : ∀ (trigger_ms min_reentry_ms : Nat),
    trigger_ms ≤ min_reentry_ms →
      cooldown_min_reentry_floor trigger_ms min_reentry_ms = min_reentry_ms := by
  intro trigger_ms min_reentry_ms hle
  exact Nat.max_eq_right hle

theorem cooldown_min_reentry_floor_raises_one_hour_to_two :
    cooldown_min_reentry_floor 3600000 7200000 = 7200000 := by decide

theorem cooldown_min_reentry_floor_keeps_four_hours_over_two :
    cooldown_min_reentry_floor 14400000 7200000 = 14400000 := by decide

theorem cooldown_min_reentry_floor_arms_floor_without_trigger :
    cooldown_min_reentry_floor 0 7200000 = 7200000 := by decide

theorem cooldown_win_reentry_ineligible_full_floor : ∀ (win_ms min_reentry_ms : Nat),
    cooldown_win_reentry_ms (false) win_ms min_reentry_ms = min_reentry_ms := by
  intro win_ms min_reentry_ms
  rfl

theorem cooldown_win_reentry_eligible_is_min : ∀ (win_ms min_reentry_ms : Nat),
    cooldown_win_reentry_ms (true) win_ms min_reentry_ms = min win_ms min_reentry_ms := by
  intro win_ms min_reentry_ms
  rfl

theorem cooldown_win_reentry_never_lengthens_floor :
    ∀ (eligible : Bool) (win_ms min_reentry_ms : Nat),
      cooldown_win_reentry_ms eligible win_ms min_reentry_ms ≤ min_reentry_ms := by
  intro eligible win_ms min_reentry_ms
  cases eligible with
  | false => exact Nat.le_refl min_reentry_ms
  | true => exact Nat.min_le_right win_ms min_reentry_ms

theorem cooldown_win_reentry_default_pin :
    cooldown_win_reentry_ms (true) 300000 7200000 = 300000 := by decide

theorem cooldown_win_reentry_shorter_floor_pin :
    cooldown_win_reentry_ms (true) 300000 60000 = 60000 := by decide

theorem cooldown_win_reentry_ineligible_pin :
    cooldown_win_reentry_ms (false) 300000 7200000 = 7200000 := by decide

theorem cooldown_low_yield_trigger_uses_band : ∀ (existing oor_ms repeat_ms max_exits d min_ms high low : Nat) (en k : Bool),
    cooldown_ms (false) existing oor_ms repeat_ms max_exits en k d min_ms high low =
      cooldown_low_yield_ms en k d oor_ms min_ms high low := by
  intro existing oor_ms repeat_ms max_exits d min_ms high low en k
  rfl

theorem cooldown_merge_until_is_max : ∀ (existing candidate : Nat),
    cooldown_merge_until existing candidate = max existing candidate := by
  intro existing candidate
  rfl

theorem cooldown_merge_until_ge_existing : ∀ (existing candidate : Nat),
    existing ≤ cooldown_merge_until existing candidate := by
  intro existing candidate
  exact Nat.le_max_left existing candidate

theorem cooldown_merge_until_ge_candidate : ∀ (existing candidate : Nat),
    candidate ≤ cooldown_merge_until existing candidate := by
  intro existing candidate
  exact Nat.le_max_right existing candidate

theorem cooldown_merge_until_never_shortens : ∀ (existing candidate : Nat),
    existing ≤ cooldown_merge_until existing candidate ∧
      candidate ≤ cooldown_merge_until existing candidate := by
  intro existing candidate
  constructor
  · exact Nat.le_max_left existing candidate
  · exact Nat.le_max_right existing candidate

theorem cooldown_merge_until_comm : ∀ (a b : Nat),
    cooldown_merge_until a b = cooldown_merge_until b a := by
  intro a b
  exact Nat.max_comm a b

theorem cooldown_merge_oor_count_ge_existing : ∀ (existing candidate : Nat),
    existing ≤ cooldown_merge_oor_count existing candidate := by
  intro existing candidate
  exact Nat.le_max_left existing candidate

theorem cooldown_merge_oor_count_ge_candidate : ∀ (existing candidate : Nat),
    candidate ≤ cooldown_merge_oor_count existing candidate := by
  intro existing candidate
  exact Nat.le_max_right existing candidate

theorem cooldown_merge_oor_count_preserves_existing : ∀ (existing : Nat),
    cooldown_merge_oor_count existing 0 = existing := by
  intro existing
  simp [cooldown_merge_oor_count]

theorem cooldown_merge_until_concrete_shorter_candidate_kept : cooldown_merge_until 14400000 3600000 = 14400000 := by decide

theorem cooldown_merge_until_concrete_longer_candidate_wins : cooldown_merge_until 3600000 14400000 = 14400000 := by decide

/-! ## Rebalance crystallization debit -/

theorem rebalance_factor_zero_no_debit : ∀ (net crystallized : Nat), (adjustedRebalanceBenefitCents (net) (0) (crystallized)) = net := by intro net crystallized; simp [adjustedRebalanceBenefitCents]

theorem rebalance_zero_crystallized_no_debit : ∀ (net factor : Nat), (adjustedRebalanceBenefitCents (net) (factor) (0)) = net := by intro net factor; simp [adjustedRebalanceBenefitCents]

theorem rebalance_default_factor_debits_crystallized : (adjustedRebalanceBenefitCents (1000) (10000) (300)) = 700 := by decide

theorem rebalance_adjusted_saturates_at_zero : (adjustedRebalanceBenefitCents (100) (10000) (300)) = 0 := by decide

theorem rebalance_monotone_in_crystallized : ∀ (net factor c1 c2 : Nat), c1 ≤ c2 → (adjustedRebalanceBenefitCents (net) (factor) (c2)) ≤ (adjustedRebalanceBenefitCents (net) (factor) (c1)) := by
  intro net factor c1 c2 hle
  have hmul : factor * c1 ≤ factor * c2 := Nat.mul_le_mul_left factor hle
  have hdiv : (factor * c1) / 10000 ≤ (factor * c2) / 10000 := Nat.div_le_div_right hmul
  simp only [adjustedRebalanceBenefitCents]
  omega

theorem rebalance_debit_covering_net_never_ok : ∀ (net factor crystallized minBenefit : Nat), net ≤ (factor * crystallized) / 10000 → (rebalanceBenefitOk (net) (factor) (crystallized) (minBenefit)) = false := by
  intro net factor crystallized minBenefit hle
  have hadj : (adjustedRebalanceBenefitCents (net) (factor) (crystallized)) = 0 := by simp only [adjustedRebalanceBenefitCents]; omega
  simp [rebalanceBenefitOk, hadj]

theorem rebalance_zero_crystallized_ok_iff_above_min : ∀ (net factor minBenefit : Nat), (rebalanceBenefitOk (net) (factor) (0) (minBenefit)) = (decide (minBenefit < net)) := by intro net factor minBenefit; simp [rebalanceBenefitOk, adjustedRebalanceBenefitCents]

theorem rebalance_benefit_ok_above_min_after_debit : (rebalanceBenefitOk (1000) (10000) (300) (100)) = true := by decide

theorem rebalance_benefit_blocked_below_min_after_debit : (rebalanceBenefitOk (1000) (10000) (950) (100)) = false := by decide

/-! ## Recovery-force rebalance guard -/

theorem rebalance_force_zero_carry_never : ∀ (forceEligible : Bool), (rebalanceForceOk (0) (forceEligible)) = false := by
  intro f
  cases f <;> simp [rebalanceForceOk]

theorem rebalance_force_requires_positive_carry : ∀ (net : Nat) (forceEligible : Bool), (rebalanceForceOk (net) (forceEligible)) = true → 0 < net ∧ forceEligible = true := by
  intro net f h
  cases f with
  | false => simp [rebalanceForceOk] at h
  | true =>
    simp [rebalanceForceOk] at h
    exact ⟨h, rfl⟩

theorem rebalance_force_positive_carry_eligible : ∀ (net : Nat), 0 < net → (rebalanceForceOk (net) true) = true := by
  intro net h
  simp [rebalanceForceOk, h]

theorem rebalance_force_ineligible_never : ∀ (net : Nat), (rebalanceForceOk (net) false) = false := by
  intro net
  simp [rebalanceForceOk]

theorem rebalance_force_cases : (rebalanceForceOk (0) true) = false ∧ (rebalanceForceOk (1) true) = true ∧ (rebalanceForceOk (100) false) = false := by decide

/-! ## Launch equity take-profit -/

theorem launch_tp_semantics : ∀ (p b t : Nat), (launchTpTriggered (p) (b) (t)) = (decide (0 < t) && decide (0 < b) && decide (b * (10000 + t) ≤ p * 10000)) := by intro p b t; rfl

theorem launch_tp_threshold_zero_never : ∀ (p b : Nat), (launchTpTriggered (p) (b) (0)) = false := by intro p b; simp [launchTpTriggered]

theorem launch_tp_basis_zero_never : ∀ (p t : Nat), (launchTpTriggered (p) (0) (t)) = false := by intro p t; simp [launchTpTriggered]

theorem launch_tp_proceeds_below_basis_never : ∀ (p b t : Nat), p < b → (launchTpTriggered (p) (b) (t)) = false := by
  intro p b t hlt
  have h1 : b * 10000 ≤ b * (10000 + t) := Nat.mul_le_mul_left b (Nat.le_add_right 10000 t)
  have h2 : p * 10000 < b * 10000 := (Nat.mul_lt_mul_right (show 0 < 10000 by decide)).mpr hlt
  have hnot : ¬ (b * (10000 + t) ≤ p * 10000) := by omega
  simp [launchTpTriggered, hnot]

theorem launch_tp_exact_boundary_triggers : ∀ (p b t : Nat), 0 < t → 0 < b → p * 10000 = b * (10000 + t) → (launchTpTriggered (p) (b) (t)) = true := by
  intro p b t ht hb heq
  have hle : b * (10000 + t) ≤ p * 10000 := by omega
  simp [launchTpTriggered, ht, hb, hle]

theorem launch_tp_at_exact_threshold_concrete : (launchTpTriggered (11000) (10000) (1000)) = true := by decide

theorem launch_tp_one_cent_below_boundary_quiet : (launchTpTriggered (10999) (10000) (1000)) = false := by decide

theorem launch_tp_well_above_triggers : (launchTpTriggered (15000) (10000) (1000)) = true := by decide

theorem launch_tp_flat_position_quiet : (launchTpTriggered (10000) (10000) (1000)) = false := by decide

/-! ## Directional rebalance -/

/-! ## SOL-denominated daily drawdown gate -/

theorem sol_dd_disabled_never : ∀ (b c t : Nat) (k : Bool), (solDailyDrawdownBreached (b) (c) (t) (false) (k)) = false := by
  intro b c t k; simp [solDailyDrawdownBreached]

theorem sol_dd_unknown_never : ∀ (b c t : Nat) (e : Bool), (solDailyDrawdownBreached (b) (c) (t) (e) (false)) = false := by
  intro b c t e; simp [solDailyDrawdownBreached]

theorem sol_dd_threshold_zero_never : ∀ (b c : Nat) (e k : Bool), (solDailyDrawdownBreached (b) (c) (0) (e) (k)) = false := by
  intro b c e k; simp [solDailyDrawdownBreached]

theorem sol_dd_baseline_zero_never : ∀ (c t : Nat) (e k : Bool), (solDailyDrawdownBreached (0) (c) (t) (e) (k)) = false := by
  intro c t e k; simp [solDailyDrawdownBreached]

theorem sol_dd_current_at_or_above_baseline_never : ∀ (b c t : Nat), b ≤ c → (solDailyDrawdownBreached (b) (c) (t) (true) (true)) = false := by
  intro b c t hge
  have hnot : ¬ (c < b) := by omega
  simp [solDailyDrawdownBreached, hnot]

theorem sol_dd_exact_boundary_breaches : ∀ (b c t : Nat), 0 < b → 0 < t → c < b → b * t = (b - c) * 10000 → (solDailyDrawdownBreached (b) (c) (t) (true) (true)) = true := by
  intro b c t hb ht hlt heq
  have hle : b * t ≤ (b - c) * 10000 := by omega
  simp [solDailyDrawdownBreached, ht, hb, hlt, hle]

theorem sol_dd_concrete_breach : (solDailyDrawdownBreached (10000) (9000) (1000) (true) (true)) = true := by decide

theorem sol_dd_concrete_below_threshold_quiet : (solDailyDrawdownBreached (10000) (9500) (1000) (true) (true)) = false := by decide

theorem sol_dd_concrete_disabled_quiet : (solDailyDrawdownBreached (10000) (5000) (1000) (false) (true)) = false := by decide

theorem sol_dd_concrete_unknown_quiet : (solDailyDrawdownBreached (10000) (5000) (1000) (true) (false)) = false := by decide

theorem sol_dd_concrete_flat_quiet : (solDailyDrawdownBreached (10000) (10000) (1000) (true) (true)) = false := by decide

theorem rebalance_direction_both_always : ∀ (delta : Int), (rebalanceDirectionOk (0) (delta)) = true := by intro delta; rfl

theorem rebalance_direction_up_negative_blocks : ∀ (delta : Int), delta < 0 → (rebalanceDirectionOk (1) (delta)) = false := by
  intro delta hd
  have hnot : ¬ (0 ≤ delta) := by omega
  simp [rebalanceDirectionOk, hnot]

theorem rebalance_direction_down_positive_blocks : ∀ (delta : Int), 0 < delta → (rebalanceDirectionOk (2) (delta)) = false := by
  intro delta hd
  have hnot : ¬ (delta ≤ 0) := by omega
  simp [rebalanceDirectionOk, hnot]

theorem rebalance_direction_up_nonnegative_ok : ∀ (delta : Int), 0 ≤ delta → (rebalanceDirectionOk (1) (delta)) = true := by intro delta hd; simp [rebalanceDirectionOk, hd]

theorem rebalance_direction_down_nonpositive_ok : ∀ (delta : Int), delta ≤ 0 → (rebalanceDirectionOk (2) (delta)) = true := by intro delta hd; simp [rebalanceDirectionOk, hd]

/-- Exhaustive direction table: dir ∈ {0 both, 1 up, 2 down} × delta ∈ {-2..2}. -/
def rebalance_dir_cases : List (Nat × Int × Bool) :=
  [(0, -2, true), (0, -1, true), (0, 0, true), (0, 1, true), (0, 2, true),
   (1, -2, false), (1, -1, false), (1, 0, true), (1, 1, true), (1, 2, true),
   (2, -2, true), (2, -1, true), (2, 0, true), (2, 1, false), (2, 2, false)]

theorem rebalance_direction_table_cases : (rebalance_dir_cases.length) = 15 := by decide

theorem rebalance_direction_table_exhaustive : (rebalance_dir_cases.all fun c => (rebalanceDirectionOk (c.1) (c.2.1)) == (c.2.2)) = true := by decide

/-! ## Reshape trigger -/

theorem reshape_trigger_zero_never : ∀ (drift : Nat) (inRange : Bool), (reshapeDue (drift) (0) (inRange)) = false := by intro drift inRange; simp [reshapeDue]

theorem reshape_out_of_range_never : ∀ (drift trigger : Nat), (reshapeDue (drift) (trigger) (false)) = false := by intro drift trigger; rfl

theorem reshape_below_trigger_quiet : ∀ (drift trigger : Nat) (inRange : Bool), drift < trigger → (reshapeDue (drift) (trigger) (inRange)) = false := by
  intro drift trigger inRange hd
  have hnot : ¬ (trigger ≤ drift) := by omega
  simp [reshapeDue, hnot]

theorem reshape_at_trigger_in_range_fires : ∀ (trigger : Nat), 0 < trigger → (reshapeDue (trigger) (trigger) (true)) = true := by intro trigger ht; simp [reshapeDue, ht]

theorem reshape_above_trigger_in_range_fires : ∀ (drift trigger : Nat), 0 < trigger → trigger ≤ drift → (reshapeDue (drift) (trigger) (true)) = true := by intro drift trigger ht hd; simp [reshapeDue, ht, hd]

theorem reshape_at_trigger_out_of_range_quiet : (reshapeDue (4) (4) (false)) = false := by decide

theorem reshape_above_trigger_in_range_concrete : (reshapeDue (5) (4) (true)) = true := by decide

theorem reshape_below_trigger_concrete_quiet : (reshapeDue (3) (4) (true)) = false := by decide

/-! ## Entry range/deposit side compatibility -/

/-- Field incident 2026-12-15 (CALYPSO -269 active, range -282..-272):
forced single-sided-X into that below-market band is rejected. -/
theorem entry_range_incident_forced_x_below_band_blocks :
    (entryRangeCompatible (2) (-269) (-282) (-272)) = false := by decide

/-- The same below-market band funded single-sided in Y is compatible (the
fix: below-market range holds quote Y, not X). -/
theorem entry_range_incident_forced_y_below_band_ok :
    (entryRangeCompatible (1) (-269) (-282) (-272)) = true := by decide

/-- Any forced single-sided-X range wholly below the active bin is rejected. -/
theorem entry_range_forced_x_below_band_blocks :
    ∀ (active lower upper : Int), lower ≤ upper → upper < active →
      (entryRangeCompatible (2) (active) (lower) (upper)) = false := by
  intro active lower upper hrange hbelow
  have hnot : ¬ (active < lower) := by omega
  simp [entryRangeCompatible, hnot]

/-- Any forced single-sided-Y range wholly below the active bin is accepted. -/
theorem entry_range_forced_y_below_band_ok :
    ∀ (active lower upper : Int), upper < active → (entryRangeCompatible (1) (active) (lower) (upper)) = true := by
  intro active lower upper hbelow
  simp [entryRangeCompatible, hbelow]

/-- A forced single-sided-Y band that reaches/straddles the active bin is
rejected (it would not be a below-market dip band). -/
theorem entry_range_forced_y_at_or_above_active_blocks :
    ∀ (active lower upper : Int), active ≤ upper → (entryRangeCompatible (1) (active) (lower) (upper)) = false := by
  intro active lower upper hle
  have hnot : ¬ (upper < active) := by omega
  simp [entryRangeCompatible, hnot]

/-- Two-sided entry requires the active bin strictly inside the range. -/
theorem entry_range_two_sided_needs_strict_interior :
    ∀ (active lower upper : Int), ¬ (lower < active ∧ active < upper) →
      (entryRangeCompatible (0) (active) (lower) (upper)) = false := by
  intro active lower upper hnot
  by_cases hl : lower < active
  · have hu : ¬ (active < upper) := fun h => hnot (And.intro hl h)
    simp [entryRangeCompatible, hu]
  · simp [entryRangeCompatible, hl]

/-- Exhaustive relation table around a concrete range 4980..5020 with active
bins below (4970), inside (5000), and above (5030) the range for every mode. -/
def entry_range_cases : List (Nat × Int × Bool) :=
  [(1, 4970, false), (1, 5000, false), (1, 5030, true),
   (2, 4970, true), (2, 5000, false), (2, 5030, false),
   (3, 4970, false), (3, 5000, true), (3, 5030, true),
   (4, 4970, true), (4, 5000, true), (4, 5030, false),
   (0, 4970, false), (0, 5000, true), (0, 5030, false)]

theorem entry_range_table_exhaustive :
    (entry_range_cases.all fun c =>
      (entryRangeCompatible (c.1) (c.2.1) (4980) (5020)) == (c.2.2)) = true := by decide

/-- Mutant control: swapping the forced-Y and forced-X rules flips the field
incident case and must fail this check. -/
theorem entry_range_incident_wrong_side_mutant :
    ((entryRangeCompatible (1) (-269) (-282) (-272)) == false) = false := by decide

/-! ## Raydium paper-only CLMM lane -/

theorem raydium_disabled_never_runs : ∀ (p : Bool), (raydium_paper_runs (false) (p)) = false := by intro p; rfl

theorem raydium_live_never_runs : ∀ (e : Bool), (raydium_paper_runs (e) (false)) = false := by decide

theorem raydium_runs_iff_both : ∀ (e p : Bool), (raydium_paper_runs (e) (p)) = ((e) && (p)) := by intro e p; rfl

theorem raydium_runs_when_enabled_paper : (raydium_paper_runs (true) (true)) = true := by decide

theorem raydium_candidate_wrong_venue_rejects : ∀ (p t f v fk ak : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (false) (p) (t) (f) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro p t f v fk ak tvl apr age tf af agf; rfl

theorem raydium_candidate_price_not_positive_rejects : ∀ (c t f v fk ak : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (c) (false) (t) (f) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c t f v fk ak tvl apr age tf af agf; simp [raydium_candidate_admitted]

theorem raydium_candidate_tick_not_positive_rejects : ∀ (c p f v fk ak : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (c) (p) (false) (f) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p f v fk ak tvl apr age tf af agf; simp [raydium_candidate_admitted]

theorem raydium_candidate_fee_rate_not_positive_rejects : ∀ (c p t v fk ak : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (c) (p) (t) (false) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t v fk ak tvl apr age tf af agf; simp [raydium_candidate_admitted]

theorem raydium_candidate_volume_not_positive_rejects : ∀ (c p t f fk ak : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (c) (p) (t) (f) (false) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t f fk ak tvl apr age tf af agf; simp [raydium_candidate_admitted]

theorem raydium_candidate_fee_apr_unknown_rejects : ∀ (c p t f v ak : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (c) (p) (t) (f) (v) (false) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t f v ak tvl apr age tf af agf; simp [raydium_candidate_admitted]

theorem raydium_candidate_age_unknown_rejects : ∀ (c p t f v fk : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (c) (p) (t) (f) (v) (fk) (false) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t f v fk tvl apr age tf af agf; simp [raydium_candidate_admitted]

theorem raydium_candidate_semantics : ∀ (c p t f v fk ak : Bool) (tvl apr age tf af agf : Nat), (raydium_candidate_admitted (c) (p) (t) (f) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = (((((((c) && (p)) && (t)) && (f)) && (v)) && (fk)) && (ak) && decide (tf ≤ tvl) && decide (af ≤ apr) && decide (agf ≤ age)) := by intro c p t f v fk ak tvl apr age tf af agf; rfl

theorem raydium_candidate_tvl_below_floor_rejects : (raydium_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (19999) (5000) (2400) (20000) (5000) (2400)) = false := by decide

theorem raydium_candidate_tvl_at_floor_admits : (raydium_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (20000) (5000) (2400) (20000) (5000) (2400)) = true := by decide

theorem raydium_candidate_fee_apr_below_floor_rejects : (raydium_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (20000) (4999) (2400) (20000) (5000) (2400)) = false := by decide

theorem raydium_candidate_age_below_floor_rejects : (raydium_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (20000) (5000) (2399) (20000) (5000) (2400)) = false := by decide

theorem raydium_candidate_all_valid_admits : (raydium_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (30000) (9000) (9600) (20000) (5000) (2400)) = true := by decide

theorem raydium_exit_closed_holds : ∀ (s t tb : Bool), (raydium_exit_reason (true) (s) (t) (tb)) = 0 := by decide

theorem raydium_exit_stop_loss_wins : ∀ (t tb : Bool), (raydium_exit_reason (false) (true) (t) (tb)) = 1 := by decide

theorem raydium_exit_take_profit_wins_over_timebox : ∀ (tb : Bool), (raydium_exit_reason (false) (false) (true) (tb)) = 2 := by decide

theorem raydium_exit_timebox_alone : (raydium_exit_reason (false) (false) (false) (true)) = 3 := by decide

theorem raydium_exit_idle_holds : (raydium_exit_reason (false) (false) (false) (false)) = 0 := by decide

theorem raydium_exit_zero_deposit_holds : ∀ (cl : Bool) (eq s t age mx : Nat), (raydium_exit_c (cl) (eq) (0) (s) (t) (age) (mx)) = 0 := by intro cl eq s t age mx; rfl

theorem raydium_exit_closed_position_holds : (raydium_exit_c (true) (8000) (10000) (1500) (1000) (999999) (1000)) = 0 := by decide

theorem raydium_exit_stop_loss_at_boundary : (raydium_exit_c (false) (8500) (10000) (1500) (1000) (0) (100000)) = 1 := by decide

theorem raydium_exit_stop_loss_below_boundary : (raydium_exit_c (false) (8499) (10000) (1500) (1000) (0) (100000)) = 1 := by decide

theorem raydium_exit_above_stop_loss_holds : (raydium_exit_c (false) (8501) (10000) (1500) (1000) (0) (100000)) = 0 := by decide

theorem raydium_exit_take_profit_at_boundary : (raydium_exit_c (false) (11000) (10000) (1500) (1000) (0) (100000)) = 2 := by decide

theorem raydium_exit_stop_loss_wins_over_timebox : (raydium_exit_c (false) (8000) (10000) (1500) (1000) (100000) (100000)) = 1 := by decide

theorem raydium_exit_take_profit_wins_over_timebox_c : (raydium_exit_c (false) (11000) (10000) (1500) (1000) (100000) (100000)) = 2 := by decide

theorem raydium_exit_timebox_at_max_hold : (raydium_exit_c (false) (10000) (10000) (1500) (1000) (100000) (100000)) = 3 := by decide

theorem raydium_exit_below_max_hold_holds : (raydium_exit_c (false) (10000) (10000) (1500) (1000) (99999) (100000)) = 0 := by decide

theorem raydium_exit_stop_above_100pct_never_fires : (raydium_exit_c (false) (0) (10000) (15000) (1000) (0) (100000)) = 0 := by decide

theorem raydium_close_costs_zero_size : ∀ (f a h s cv tx : Nat), (raydium_close_costs_c (0) (f) (a) (h) (s) (cv) (tx)) = 0 := by intro f a h s cv tx; rfl

theorem raydium_close_costs_model_vector : (raydium_close_costs_c (10000) (400) (200) (1) (50) (500) (100)) = 122 := by decide

theorem raydium_close_costs_zero_rates : (raydium_close_costs_c (10000) (400) (200) (0) (0) (0) (0)) = 0 := by decide

theorem raydium_close_costs_swap_round_trip : (raydium_close_costs_c (10000) (0) (0) (0) (50) (0) (0)) = 100 := by decide

theorem raydium_close_costs_harvest_over_age : (raydium_close_costs_c (10000) (0) (200) (1) (0) (0) (0)) = 2 := by decide

theorem raydium_close_costs_conversion_on_fees : (raydium_close_costs_c (10000) (400) (0) (0) (0) (500) (0)) = 20 := by decide

theorem raydium_close_costs_two_txs : (raydium_close_costs_c (10000) (0) (0) (0) (0) (0) (1000)) = 2 := by decide

theorem raydium_realized_gain_semantics : ∀ (v f c d : Nat), (raydium_realized_gain_c (v) (f) (c) (d)) = ((v + f) - (c + d)) := by intro v f c d; rfl

theorem raydium_realized_loss_semantics : ∀ (v f c d : Nat), (raydium_realized_loss_c (v) (f) (c) (d)) = ((c + d) - (v + f)) := by intro v f c d; rfl

theorem raydium_flat_trip_close_costs_are_loss : (raydium_realized_loss_c (10000) (0) (25) (10000)) = 25 := by decide

theorem raydium_flat_trip_close_costs_no_gain : (raydium_realized_gain_c (10000) (0) (25) (10000)) = 0 := by decide

theorem raydium_close_costs_reduce_gain : (raydium_realized_gain_c (11200) (200) (110) (10000)) = 1290 := by decide

theorem raydium_close_costs_reduce_gain_from_gross : (raydium_realized_gain_c (11200) (200) (0) (10000)) = 1400 := by decide

theorem raydium_fees_cover_close_costs : (raydium_realized_gain_c (10000) (500) (126) (10000)) = 374 := by decide

theorem raydium_fees_cover_close_costs_no_loss : (raydium_realized_loss_c (10000) (500) (126) (10000)) = 0 := by decide

theorem raydium_loss_not_clamped_away : (raydium_realized_loss_c (8000) (0) (100) (10000)) = 2100 := by decide

theorem raydium_loss_is_not_a_gain : (raydium_realized_gain_c (8000) (0) (100) (10000)) = 0 := by decide

theorem raydium_flat_trip_no_costs_no_gain : (raydium_realized_gain_c (10000) (0) (0) (10000)) = 0 := by decide

theorem raydium_flat_trip_no_costs_no_loss : (raydium_realized_loss_c (10000) (0) (0) (10000)) = 0 := by decide

/-! ## Orca paper-only Whirlpool lane -/

theorem orca_disabled_never_runs : ∀ (p : Bool), (orca_paper_runs (false) (p)) = false := by intro p; rfl

theorem orca_live_never_runs : ∀ (e : Bool), (orca_paper_runs (e) (false)) = false := by decide

theorem orca_runs_iff_both : ∀ (e p : Bool), (orca_paper_runs (e) (p)) = ((e) && (p)) := by intro e p; rfl

theorem orca_runs_when_enabled_paper : (orca_paper_runs (true) (true)) = true := by decide

theorem orca_candidate_wrong_venue_rejects : ∀ (p t tk f d l s v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (false) (p) (t) (tk) (f) (d) (l) (s) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro p t tk f d l s v fk ak tvl apr age tf af agf; rfl

theorem orca_candidate_price_not_positive_rejects : ∀ (c t tk f d l s v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (false) (t) (tk) (f) (d) (l) (s) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c t tk f d l s v fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_tick_spacing_not_positive_rejects : ∀ (c p tk f d l s v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (false) (tk) (f) (d) (l) (s) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p tk f d l s v fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_tick_unknown_rejects : ∀ (c p t f d l s v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (false) (f) (d) (l) (s) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t f d l s v fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_fee_rate_unusable_rejects : ∀ (c p t tk d l s v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (tk) (false) (d) (l) (s) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t tk d l s v fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_decimals_unknown_rejects : ∀ (c p t tk f l s v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (tk) (f) (false) (l) (s) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t tk f l s v fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_no_active_liquidity_rejects : ∀ (c p t tk f d s v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (tk) (f) (d) (false) (s) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t tk f d s v fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_safety_flag_rejects : ∀ (c p t tk f d l v fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (tk) (f) (d) (l) (false) (v) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t tk f d l v fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_volume_not_positive_rejects : ∀ (c p t tk f d l s fk ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (tk) (f) (d) (l) (s) (false) (fk) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t tk f d l s fk ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_fee_apr_unknown_rejects : ∀ (c p t tk f d l s v ak : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (tk) (f) (d) (l) (s) (v) (false) (ak) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t tk f d l s v ak tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_age_unknown_rejects : ∀ (c p t tk f d l s v fk : Bool) (tvl apr age tf af agf : Nat), (orca_candidate_admitted (c) (p) (t) (tk) (f) (d) (l) (s) (v) (fk) (false) (tvl) (apr) (age) (tf) (af) (agf)) = false := by intro c p t tk f d l s v fk tvl apr age tf af agf; simp [orca_candidate_admitted]

theorem orca_candidate_tvl_below_floor_rejects : (orca_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (19999) (5000) (2400) (20000) (5000) (2400)) = false := by decide

theorem orca_candidate_tvl_at_floor_admits : (orca_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (20000) (5000) (2400) (20000) (5000) (2400)) = true := by decide

theorem orca_candidate_fee_apr_below_floor_rejects : (orca_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (20000) (4999) (2400) (20000) (5000) (2400)) = false := by decide

theorem orca_candidate_age_below_floor_rejects : (orca_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (20000) (5000) (2399) (20000) (5000) (2400)) = false := by decide

theorem orca_candidate_all_valid_admits : (orca_candidate_admitted (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (30000) (9000) (9600) (20000) (5000) (2400)) = true := by decide



theorem clmm_dlmm_pro_wrong_venue_rejects : ∀ (is_venue price_pos tick_pos tick_int decimals_known schedule_known : Bool) (is_active eligible activation_known breaker_clear actions_clear safe : Bool) (tvl_known volume_pos fee_apr_known age_known sol_quote sol_quote_only : Bool) (volume30m_known fee_tvl30m_known fee_tvl1h_known base_fee_known launchpad_present require_launchpad : Bool) (has_fee_scheduler require_fee_scheduler : Bool) (tvl_cents fee_apr_hundredths age_seconds volume30m_cents fee_tvl30m_ppm : Nat) (fee_tvl1h_ppm base_fee_ppm now_ms activation_ms min_tvl_cents : Nat) (min_fee_apr_hundredths min_pool_age_seconds max_pool_age_seconds min_volume30m_cents min_fee_tvl30m_ppm : Nat) (min_fee_tvl1h_ppm min_base_fee_ppm : Nat), (clmm_dlmm_pro_candidate_admitted (1) (b0) (b1) (b2) (b3) (b4) (b5) (b6) (b7) (b8) (b9) (b10) (b11) (b12) (b13) (b14) (b15) (b16) (b17) (b18) (b19) (b20) (b21) (b22) (b23) (b24) (b25) (n0) (n1) (n2) (n3) (n4) (n5) (n6) (n7) (n8) (n9) (n10) (n11) (n12) (n13) (n14) (n15) (n16)) = false := by
  intro b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 b10 b11 b12 b13 b14 b15 b16 b17 b18 b19 b20 b21 b22 b23 b24 b25 n0 n1 n2 n3 n4 n5 n6 n7 n8 n9 n10 n11 n12 n13 n14 n15 n16
  simp [clmm_dlmm_pro_candidate_admitted]

theorem clmm_dlmm_pro_sol_quote_rejects : ∀ (is_venue price_pos tick_pos tick_int decimals_known schedule_known : Bool) (is_active eligible activation_known breaker_clear actions_clear safe : Bool) (tvl_known volume_pos fee_apr_known age_known sol_quote sol_quote_only : Bool) (volume30m_known fee_tvl30m_known fee_tvl1h_known base_fee_known launchpad_present require_launchpad : Bool) (has_fee_scheduler require_fee_scheduler : Bool) (tvl_cents fee_apr_hundredths age_seconds volume30m_cents fee_tvl30m_ppm : Nat) (fee_tvl1h_ppm base_fee_ppm now_ms activation_ms min_tvl_cents : Nat) (min_fee_apr_hundredths min_pool_age_seconds max_pool_age_seconds min_volume30m_cents min_fee_tvl30m_ppm : Nat) (min_fee_tvl1h_ppm min_base_fee_ppm : Nat), (clmm_dlmm_pro_candidate_admitted (2) (b0) (b1) (b2) (b3) (b4) (b5) (b6) (b7) (b8) (b9) (b10) (b11) (b12) (b13) (b14) (b15) (false) (true) (b18) (b19) (b20) (b21) (b22) (b23) (b24) (b25) (n0) (n1) (n2) (n3) (n4) (n5) (n6) (n7) (n8) (n9) (n10) (n11) (n12) (n13) (n14) (n15) (n16)) = false := by
  intro b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 b10 b11 b12 b13 b14 b15 b16 b17 b18 b19 b20 b21 b22 b23 b24 b25 n0 n1 n2 n3 n4 n5 n6 n7 n8 n9 n10 n11 n12 n13 n14 n15 n16
  simp [clmm_dlmm_pro_candidate_admitted]

theorem clmm_dlmm_pro_launchpad_required_rejects : ∀ (is_venue price_pos tick_pos tick_int decimals_known schedule_known : Bool) (is_active eligible activation_known breaker_clear actions_clear safe : Bool) (tvl_known volume_pos fee_apr_known age_known sol_quote sol_quote_only : Bool) (volume30m_known fee_tvl30m_known fee_tvl1h_known base_fee_known launchpad_present require_launchpad : Bool) (has_fee_scheduler require_fee_scheduler : Bool) (tvl_cents fee_apr_hundredths age_seconds volume30m_cents fee_tvl30m_ppm : Nat) (fee_tvl1h_ppm base_fee_ppm now_ms activation_ms min_tvl_cents : Nat) (min_fee_apr_hundredths min_pool_age_seconds max_pool_age_seconds min_volume30m_cents min_fee_tvl30m_ppm : Nat) (min_fee_tvl1h_ppm min_base_fee_ppm : Nat), (clmm_dlmm_pro_candidate_admitted (2) (b0) (b1) (b2) (b3) (b4) (b5) (b6) (b7) (b8) (b9) (b10) (b11) (b12) (b13) (b14) (b15) (b16) (b17) (b18) (b19) (b20) (b21) (false) (true) (b24) (b25) (n0) (n1) (n2) (n3) (n4) (n5) (n6) (n7) (n8) (n9) (n10) (n11) (n12) (n13) (n14) (n15) (n16)) = false := by
  intro b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 b10 b11 b12 b13 b14 b15 b16 b17 b18 b19 b20 b21 b22 b23 b24 b25 n0 n1 n2 n3 n4 n5 n6 n7 n8 n9 n10 n11 n12 n13 n14 n15 n16
  simp [clmm_dlmm_pro_candidate_admitted]

theorem clmm_dlmm_pro_scheduler_required_rejects : ∀ (is_venue price_pos tick_pos tick_int decimals_known schedule_known : Bool) (is_active eligible activation_known breaker_clear actions_clear safe : Bool) (tvl_known volume_pos fee_apr_known age_known sol_quote sol_quote_only : Bool) (volume30m_known fee_tvl30m_known fee_tvl1h_known base_fee_known launchpad_present require_launchpad : Bool) (has_fee_scheduler require_fee_scheduler : Bool) (tvl_cents fee_apr_hundredths age_seconds volume30m_cents fee_tvl30m_ppm : Nat) (fee_tvl1h_ppm base_fee_ppm now_ms activation_ms min_tvl_cents : Nat) (min_fee_apr_hundredths min_pool_age_seconds max_pool_age_seconds min_volume30m_cents min_fee_tvl30m_ppm : Nat) (min_fee_tvl1h_ppm min_base_fee_ppm : Nat), (clmm_dlmm_pro_candidate_admitted (2) (b0) (b1) (b2) (b3) (b4) (b5) (b6) (b7) (b8) (b9) (b10) (b11) (b12) (b13) (b14) (b15) (b16) (b17) (b18) (b19) (b20) (b21) (b22) (b23) (false) (true) (n0) (n1) (n2) (n3) (n4) (n5) (n6) (n7) (n8) (n9) (n10) (n11) (n12) (n13) (n14) (n15) (n16)) = false := by
  intro b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 b10 b11 b12 b13 b14 b15 b16 b17 b18 b19 b20 b21 b22 b23 b24 b25 n0 n1 n2 n3 n4 n5 n6 n7 n8 n9 n10 n11 n12 n13 n14 n15 n16
  simp [clmm_dlmm_pro_candidate_admitted]

theorem clmm_dlmm_pro_activation_future_rejects : (clmm_dlmm_pro_candidate_admitted (2) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (false) (true) (true) (true) (true) (true) (false) (true) (false) (50000000) (7300) (100) (30000) (120000) (80000) (30000) (2000000) (2000001) (2000000) (5000) (100) (0) (20000) (10000) (8000) (20000)) = false := by decide

theorem clmm_dlmm_pro_age_above_ceiling_rejects : (clmm_dlmm_pro_candidate_admitted (2) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (false) (true) (true) (true) (true) (true) (false) (true) (false) (50000000) (7300) (101) (30000) (120000) (80000) (30000) (2000000) (1000000) (2000000) (5000) (0) (100) (20000) (10000) (8000) (20000)) = false := by decide

theorem clmm_dlmm_pro_volume30m_unknown_rejects : ∀ (is_venue price_pos tick_pos tick_int decimals_known schedule_known : Bool) (is_active eligible activation_known breaker_clear actions_clear safe : Bool) (tvl_known volume_pos fee_apr_known age_known sol_quote sol_quote_only : Bool) (volume30m_known fee_tvl30m_known fee_tvl1h_known base_fee_known launchpad_present require_launchpad : Bool) (has_fee_scheduler require_fee_scheduler : Bool) (tvl_cents fee_apr_hundredths age_seconds volume30m_cents fee_tvl30m_ppm : Nat) (fee_tvl1h_ppm base_fee_ppm now_ms activation_ms min_tvl_cents : Nat) (min_fee_apr_hundredths min_pool_age_seconds max_pool_age_seconds min_volume30m_cents min_fee_tvl30m_ppm : Nat) (min_fee_tvl1h_ppm min_base_fee_ppm : Nat), (clmm_dlmm_pro_candidate_admitted (2) (b0) (b1) (b2) (b3) (b4) (b5) (b6) (b7) (b8) (b9) (b10) (b11) (b12) (b13) (b14) (b15) (b16) (b17) (false) (b19) (b20) (b21) (b22) (b23) (b24) (b25) (n0) (n1) (n2) (n3) (n4) (n5) (n6) (n7) (n8) (n9) (n10) (n11) (n12) (1) (n14) (n15) (n16)) = false := by
  intro b0 b1 b2 b3 b4 b5 b6 b7 b8 b9 b10 b11 b12 b13 b14 b15 b16 b17 b18 b19 b20 b21 b22 b23 b24 b25 n0 n1 n2 n3 n4 n5 n6 n7 n8 n9 n10 n11 n12 n13 n14 n15 n16
  simp [clmm_dlmm_pro_candidate_admitted]

theorem clmm_dlmm_pro_all_valid_admits : (clmm_dlmm_pro_candidate_admitted (2) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (true) (false) (true) (true) (true) (true) (true) (false) (true) (false) (50000000) (7300) (100) (30000) (120000) (80000) (30000) (2000000) (1000000) (2000000) (5000) (100) (0) (20000) (10000) (8000) (20000)) = true := by decide

theorem clmm_timebox_hit_at_boundary : (clmm_timebox_hit (1000) (1000)) = true := by decide

theorem clmm_timebox_hit_below_boundary_rejects : (clmm_timebox_hit (999) (1000)) = false := by decide

theorem orca_exit_closed_holds : ∀ (s t tb : Bool), (orca_exit_reason (true) (s) (t) (tb)) = 0 := by decide

theorem orca_exit_stop_loss_wins : ∀ (t tb : Bool), (orca_exit_reason (false) (true) (t) (tb)) = 1 := by decide

theorem orca_exit_take_profit_wins_over_timebox : ∀ (tb : Bool), (orca_exit_reason (false) (false) (true) (tb)) = 2 := by decide

theorem orca_exit_timebox_alone : (orca_exit_reason (false) (false) (false) (true)) = 3 := by decide

theorem orca_exit_idle_holds : (orca_exit_reason (false) (false) (false) (false)) = 0 := by decide

theorem orca_exit_zero_deposit_holds : ∀ (cl : Bool) (eq s t age mx : Nat), (orca_exit_c (cl) (eq) (0) (s) (t) (age) (mx)) = 0 := by intro cl eq s t age mx; rfl

theorem orca_exit_closed_position_holds : (orca_exit_c (true) (8000) (10000) (1500) (1000) (999999) (1000)) = 0 := by decide

theorem orca_exit_stop_loss_at_boundary : (orca_exit_c (false) (8500) (10000) (1500) (1000) (0) (100000)) = 1 := by decide

theorem orca_exit_above_stop_loss_holds : (orca_exit_c (false) (8501) (10000) (1500) (1000) (0) (100000)) = 0 := by decide

theorem orca_exit_take_profit_at_boundary : (orca_exit_c (false) (11000) (10000) (1500) (1000) (0) (100000)) = 2 := by decide

theorem orca_exit_stop_loss_wins_over_timebox : (orca_exit_c (false) (8000) (10000) (1500) (1000) (100000) (100000)) = 1 := by decide

theorem orca_exit_take_profit_wins_over_timebox_c : (orca_exit_c (false) (11000) (10000) (1500) (1000) (100000) (100000)) = 2 := by decide

theorem orca_exit_timebox_at_max_hold : (orca_exit_c (false) (10000) (10000) (1500) (1000) (100000) (100000)) = 3 := by decide

theorem orca_exit_below_max_hold_holds : (orca_exit_c (false) (10000) (10000) (1500) (1000) (99999) (100000)) = 0 := by decide

theorem orca_exit_stop_above_100pct_never_fires : (orca_exit_c (false) (0) (10000) (15000) (1000) (0) (100000)) = 0 := by decide

theorem orca_close_costs_zero_size : ∀ (f a h s cv tx : Nat), (orca_close_costs_c (0) (f) (a) (h) (s) (cv) (tx)) = 0 := by intro f a h s cv tx; rfl

theorem orca_close_costs_model_vector : (orca_close_costs_c (10000) (400) (200) (1) (50) (500) (100)) = 122 := by decide

theorem orca_close_costs_zero_rates : (orca_close_costs_c (10000) (400) (200) (0) (0) (0) (0)) = 0 := by decide

theorem orca_close_costs_swap_round_trip : (orca_close_costs_c (10000) (0) (0) (0) (50) (0) (0)) = 100 := by decide

theorem orca_close_costs_harvest_over_age : (orca_close_costs_c (10000) (0) (200) (1) (0) (0) (0)) = 2 := by decide

theorem orca_close_costs_conversion_on_fees : (orca_close_costs_c (10000) (400) (0) (0) (0) (500) (0)) = 20 := by decide

theorem orca_close_costs_two_txs : (orca_close_costs_c (10000) (0) (0) (0) (0) (0) (1000)) = 2 := by decide

theorem orca_realized_gain_semantics : ∀ (v f c d : Nat), (orca_realized_gain_c (v) (f) (c) (d)) = ((v + f) - (c + d)) := by intro v f c d; rfl

theorem orca_realized_loss_semantics : ∀ (v f c d : Nat), (orca_realized_loss_c (v) (f) (c) (d)) = ((c + d) - (v + f)) := by intro v f c d; rfl

theorem orca_flat_trip_close_costs_are_loss : (orca_realized_loss_c (10000) (0) (25) (10000)) = 25 := by decide

theorem orca_flat_trip_close_costs_no_gain : (orca_realized_gain_c (10000) (0) (25) (10000)) = 0 := by decide

theorem orca_close_costs_reduce_gain : (orca_realized_gain_c (11200) (200) (110) (10000)) = 1290 := by decide

theorem orca_close_costs_reduce_gain_from_gross : (orca_realized_gain_c (11200) (200) (0) (10000)) = 1400 := by decide

theorem orca_fees_cover_close_costs : (orca_realized_gain_c (10000) (500) (126) (10000)) = 374 := by decide

theorem orca_fees_cover_close_costs_no_loss : (orca_realized_loss_c (10000) (500) (126) (10000)) = 0 := by decide

theorem orca_loss_not_clamped_away : (orca_realized_loss_c (8000) (0) (100) (10000)) = 2100 := by decide

theorem orca_loss_is_not_a_gain : (orca_realized_gain_c (8000) (0) (100) (10000)) = 0 := by decide

theorem orca_flat_trip_no_costs_no_gain : (orca_realized_gain_c (10000) (0) (0) (10000)) = 0 := by decide

theorem orca_flat_trip_no_costs_no_loss : (orca_realized_loss_c (10000) (0) (0) (10000)) = 0 := by decide
theorem raydium_live_disabled_never_runs : ∀ (p w pt : Bool), (raydium_live_runs (false) (p) (w) (pt)) = false := by decide

theorem raydium_live_paper_never_runs : ∀ (e w pt : Bool), (raydium_live_runs (e) (true) (w) (pt)) = false := by decide

theorem raydium_live_no_wallet_never_runs : ∀ (e p pt : Bool), (raydium_live_runs (e) (p) (false) (pt)) = false := by decide

theorem raydium_live_no_port_never_runs : ∀ (e p w : Bool), (raydium_live_runs (e) (p) (w) (false)) = false := by decide

theorem raydium_live_runs_when_all_preconditions : (raydium_live_runs (true) (false) (true) (true)) = true := by decide

theorem raydium_live_runs_iff_all_preconditions : ∀ (e p w pt : Bool), (raydium_live_runs (e) (p) (w) (pt)) = ((e) && decide (p = false) && (w) && (pt)) := by decide

theorem raydium_close_before_decrease_rejected : (raydium_close_after_decrease (false) (true)) = false := by decide

theorem raydium_close_after_decrease_ok : (raydium_close_after_decrease (true) (true)) = true := by decide

theorem raydium_no_close_attempt_always_sequenced : ∀ (d : Bool), (raydium_close_after_decrease (d) (false)) = true := by decide

theorem raydium_close_requires_decrease : ∀ (d c : Bool), (raydium_close_after_decrease (d) (c)) = (decide (c = false) || d) := by decide

/-! ## Multi-venue capability, embedded-fee accounting, exit locks, unknown metrics -/

theorem non_ranged_cannot_rebalance : ∀ (atomic : Bool), (venue_can_rebalance (false) (atomic)) = false := by decide

theorem non_ranged_cannot_select_range : (venue_can_select_range (false)) = false := by decide

theorem ranged_non_atomic_cannot_rebalance : ∀ (ranged : Bool), (venue_can_rebalance (ranged) (false)) = false := by decide

theorem rebalance_only_when_ranged_and_atomic : ∀ (ranged atomic : Bool), (venue_can_rebalance (ranged) (atomic)) = (ranged && atomic) := by decide

theorem ranged_and_atomic_can_rebalance : (venue_can_rebalance (true) (true)) = true := by decide

theorem ranged_can_select_range : (venue_can_select_range (true)) = true := by decide

theorem unknown_venue_rebalance_fails_closed : ∀ (ranged atomic : Bool), (venue_capability_known (false) (venue_can_rebalance (ranged) (atomic))) = false := by decide

theorem unknown_venue_range_fails_closed : ∀ (ranged : Bool), (venue_capability_known (false) (venue_can_select_range (ranged))) = false := by decide

theorem no_capability_venue_rebalance_fails_closed : ∀ (known : Bool), (venue_capability_known (known) (venue_can_rebalance (false) (false))) = false := by decide

theorem known_capability_admits : ∀ (capability : Bool), (venue_capability_known (true) (capability)) = capability := by decide

theorem embedded_prior_fee_never_includes_embedded : ∀ (embeddedFees claimedFees : Nat), (prior_fee_credit (true) (embeddedFees) (claimedFees)) = claimedFees := by intro embeddedFees claimedFees; simp [prior_fee_credit]

theorem nonembedded_prior_fee_credits_both : ∀ (embeddedFees claimedFees : Nat), (prior_fee_credit (false) (embeddedFees) (claimedFees)) = claimedFees + embeddedFees := by intro embeddedFees claimedFees; simp [prior_fee_credit]

theorem embedded_withdrawal_does_not_double_count_concrete : (venue_realized_gain_c (true) (2288) (300) (300) (0) (0) (1988)) = 0 := by decide

theorem embedded_mutant_double_count_credits_embedded : (venue_realized_gain_c (false) (2288) (300) (300) (0) (0) (1988)) = 300 := by decide

theorem embedded_claimed_fees_still_credit : (venue_realized_gain_c (true) (2288) (300) (300) (500) (0) (1988)) = 500 := by decide

theorem nonembedded_realized_credits_both_fee_sources : (venue_realized_gain_c (false) (2288) (300) (300) (500) (0) (1988)) = 800 := by decide

theorem embedded_total_without_claims_adds_nothing : ∀ (withdrawal embeddedFees : Nat), withdrawal + (prior_fee_credit (true) (embeddedFees) (0)) = withdrawal := by intro withdrawal embeddedFees; simp [prior_fee_credit]

theorem locked_position_cannot_book_closed : ∀ (liquidityRemaining : Bool), (booked_closed (true) (liquidityRemaining)) = false := by decide

theorem remaining_liquidity_cannot_book_closed : ∀ (exitBlocked : Bool), (booked_closed (exitBlocked) (true)) = false := by decide

theorem unlocked_zero_remaining_books_closed : (booked_closed (false) (false)) = true := by decide

theorem booked_closed_iff_unblocked_and_empty : ∀ (exitBlocked liquidityRemaining : Bool), (booked_closed (exitBlocked) (liquidityRemaining)) = (!exitBlocked && !liquidityRemaining) := by decide

theorem damm_v2_partial_withdrawal_not_closed : (booked_closed (false) (true)) = false := by decide

theorem damm_v2_locked_with_zero_remaining_not_closed : (booked_closed (true) (false)) = false := by decide

theorem damm_v2_locked_partial_withdrawal_not_closed : (booked_closed (true) (true)) = false := by decide

theorem unknown_metric_never_admits_enter : ∀ (metricPasses : Bool), (enter_gate (false) (metricPasses)) = false := by decide

theorem known_passing_metric_admits_enter : (enter_gate (true) (true)) = true := by decide

theorem known_failing_metric_blocks_enter : ∀ (metricKnown : Bool), (enter_gate (metricKnown) (false)) = false := by decide

theorem enter_gate_iff_known_and_passing : ∀ (metricKnown metricPasses : Bool), (enter_gate (metricKnown) (metricPasses)) = (metricKnown && metricPasses) := by decide

theorem unknown_mark_never_fires_exit : ∀ (exitCondition : Bool), (mark_exit_fires (false) (exitCondition)) = false := by decide

theorem known_mark_trigger_fires_exit : (mark_exit_fires (true) (true)) = true := by decide

theorem known_mark_quiet_does_not_fire_exit : (mark_exit_fires (true) (false)) = false := by decide

theorem mark_exit_iff_known_and_triggered : ∀ (metricKnown exitCondition : Bool), (mark_exit_fires (metricKnown) (exitCondition)) = (metricKnown && exitCondition) := by decide

/-! ## Paper-only SOL deep-bid research lane -/

theorem sol_bid_research_never_live : ∀ (enabled : Bool), (sol_bid_research_active (enabled) (false)) = false := by decide

theorem sol_bid_research_requires_enabled : ∀ (paperTrading : Bool), (sol_bid_research_active (false) (paperTrading)) = false := by decide

theorem sol_bid_research_active_paper : (sol_bid_research_active (true) (true)) = true := by decide

theorem sol_bid_research_active_iff : ∀ (enabled paperTrading : Bool), (sol_bid_research_active (enabled) (paperTrading)) = (enabled && paperTrading) := by decide

theorem sol_bid_width_zero_rejected : ∀ (maxWidth : Nat), (sol_bid_width_ok (0) (maxWidth)) = false := by intro maxWidth; rfl

theorem sol_bid_width_at_cap_ok : (sol_bid_width_ok (63) (70)) = true := by decide

theorem sol_bid_width_over_cap_rejected : (sol_bid_width_ok (71) (70)) = false := by decide

theorem sol_bid_width_exact_required_only : ∀ (required maxWidth : Nat), (sol_bid_width_ok (required) (maxWidth)) = true → 0 < required ∧ required ≤ maxWidth := by intro required maxWidth h; simp [sol_bid_width_ok] at h; exact h

theorem sol_bid_infeasible_band_blocks_research_entry : (sol_bid_entry_admitted (true) (false)) = false := by decide

theorem sol_bid_feasible_band_admits_research_entry : (sol_bid_entry_admitted (true) (true)) = true := by decide

theorem sol_bid_inactive_lane_ignores_band : ∀ (bandOk : Bool), (sol_bid_entry_admitted (false) (bandOk)) = true := by decide

theorem sol_bid_admission_iff : ∀ (researchActive bandOk : Bool), (sol_bid_entry_admitted (researchActive) (bandOk)) = (!researchActive || bandOk) := by decide

theorem sol_bid_fill_in_band_proves : ∀ (fees observed : Bool), (sol_bid_fill_evidence (true) (fees) (observed)) = true := by decide

theorem sol_bid_fill_fees_proves : ∀ (inBand observed : Bool), (sol_bid_fill_evidence (inBand) (true) (observed)) = true := by decide

theorem sol_bid_fill_observed_proves : ∀ (inBand fees : Bool), (sol_bid_fill_evidence (inBand) (fees) (true)) = true := by decide

theorem sol_bid_fill_no_evidence_unfilled : (sol_bid_fill_evidence (false) (false) (false)) = false := by decide

theorem sol_bid_fill_evidence_iff : ∀ (inBand fees observed : Bool), (sol_bid_fill_evidence (inBand) (fees) (observed)) = (inBand || fees || observed) := by decide

theorem sol_bid_close_cost_zero_size : ∀ (x f a h s cv tx : Nat), (sol_bid_close_cost_c (0) (x) (f) (a) (h) (s) (cv) (tx)) = 0 := by intro x f a h s cv tx; rfl

theorem sol_bid_close_cost_model_vector : (sol_bid_close_cost_c (10000) (5000) (400) (200) (1) (300) (500) (500)) = 173 := by decide

theorem sol_bid_close_cost_no_x_no_swap : (sol_bid_close_cost_c (10000) (0) (400) (200) (1) (300) (500) (0)) = 22 := by decide

theorem sol_bid_close_cost_unfilled_quote_no_swap : (sol_bid_close_cost_c (10000) (0) (0) (0) (1) (1000) (0) (0)) = 0 := by decide

/-! ## Support-anchored asymmetric range lane (paper-first) -/

theorem support_range_never_live : ∀ (enabled : Bool), (support_range_active (enabled) (false)) = false := by decide

theorem support_range_requires_enabled : ∀ (paper : Bool), (support_range_active (false) (paper)) = false := by decide

theorem support_range_active_paper : (support_range_active (true) (true)) = true := by decide

theorem support_range_active_iff : ∀ (e p : Bool), (support_range_active (e) (p)) = (e && p) := by decide

theorem support_range_widen_disabled_quiet : ∀ (k p f : Bool), (support_range_widen (false) (k) (p) (f)) = false := by decide

theorem support_range_widen_unknown_peak_without_far_quiet : ∀ (e : Bool), (support_range_widen (e) (false) (true) (false)) = false := by decide

theorem support_range_widen_known_peak_fires : ∀ (f : Bool), (support_range_widen (true) (true) (true) (f)) = true := by decide

theorem support_range_widen_far_below_fires : ∀ (k p : Bool), (support_range_widen (true) (k) (p) (true)) = true := by decide

theorem support_range_widen_iff : ∀ (e k p f : Bool), (support_range_widen (e) (k) (p) (f)) = (e && ((k && p) || f)) := by decide

theorem support_range_exit_disabled_quiet : ∀ (m i t : Bool), (support_range_exit (false) (m) (i) (t)) = false := by decide

theorem support_range_exit_unknown_meta_quiet : ∀ (e i t : Bool), (support_range_exit (e) (false) (i) (t)) = false := by decide

theorem support_range_exit_healthy_quiet : ∀ (e m : Bool), (support_range_exit (e) (m) (false) (false)) = false := by decide

theorem support_range_exit_invalidated_fires : ∀ (t : Bool), (support_range_exit (true) (true) (true) (t)) = true := by decide

theorem support_range_exit_timebox_fires : ∀ (i : Bool), (support_range_exit (true) (true) (i) (true)) = true := by decide

theorem support_range_exit_iff : ∀ (e m i t : Bool), (support_range_exit (e) (m) (i) (t)) = (e && (m && (i || t))) := by decide

theorem support_range_width_min_ok : (support_range_width_ok (2) (2) (5)) = true := by decide

theorem support_range_width_too_narrow_rejected : (support_range_width_ok (2) (2) (4)) = false := by decide

theorem support_range_width_one_side_rejected : (support_range_width_ok (1) (2) (5)) = false := by decide

theorem support_range_width_iff : ∀ (l u m : Nat), (support_range_width_ok (l) (u) (m)) = (decide (2 ≤ l) && decide (2 ≤ u) && decide (l + u + 1 ≤ m)) := by intro l u m; rfl

/-! ## Previously unproven kernels: loss_magnitude_fires, dust_exit_fires,
fee_ratio, fee_known, position_closable -/

/-- Loss-magnitude floor semantics: fires iff the mark is negative and the
floor magnitude is at-or-below the loss magnitude. -/
theorem loss_magnitude_fires_iff : ∀ (neg : Bool) (mag floor_mag : Nat),
    (loss_magnitude_fires (neg) (mag) (floor_mag)) =
      (neg && decide (floor_mag ≤ mag)) := by
  intro neg mag floor_mag
  cases neg with
  | false => rfl
  | true => rfl

theorem loss_magnitude_fires_profit_never : ∀ (mag floor_mag : Nat),
    (loss_magnitude_fires (false) (mag) (floor_mag)) = false := by
  intro mag floor_mag
  rfl

theorem loss_magnitude_fires_at_boundary : ∀ (mag : Nat),
    (loss_magnitude_fires (true) (mag) (mag)) = true := by
  intro mag
  simp [loss_magnitude_fires]

theorem loss_magnitude_fires_below_boundary_holds : ∀ (mag floor_mag : Nat),
    floor_mag > mag → (loss_magnitude_fires (true) (mag) (floor_mag)) = false := by
  intro mag floor_mag hgt
  have hnot : ¬ (floor_mag ≤ mag) := by omega
  simp [loss_magnitude_fires, hnot]

/-- Dust-exit semantics: fires iff floor is on and the mark is strictly below
the dust threshold. -/
theorem dust_exit_fires_iff : ∀ (on : Bool) (mark floor : Nat),
    (dust_exit_fires (on) (mark) (floor)) = (on && decide (mark < floor)) := by
  intro on mark floor
  rfl

theorem dust_exit_fires_disabled_never : ∀ (mark floor : Nat),
    (dust_exit_fires (false) (mark) (floor)) = false := by
  intro mark floor
  rfl

theorem dust_exit_fires_at_floor_holds : ∀ (mark : Nat),
    (dust_exit_fires (true) (mark) (mark)) = false := by
  intro mark
  simp [dust_exit_fires]

/-- Fee/IL ratio kernel semantics: zero IL uses the fees-presence branch;
positive IL floors `fees / il` and caps at MAX = 2000. -/
theorem fee_ratio_zero_il : ∀ (fees : Nat),
    (fee_ratio (fees) (0)) = (fee_ratio_zero fees) := by
  intro fees
  rfl

theorem fee_ratio_positive_il : ∀ (fees il : Nat), 0 < il →
    (fee_ratio (fees) (il)) = min (fees / il) 2000 := by
  intro fees il hpos
  cases il with
  | zero => omega
  | succ p => rfl

theorem fee_ratio_zero_fees_zero_il : (fee_ratio (0) (0)) = 0 := by
  decide

theorem fee_ratio_positive_fees_zero_il : ∀ (fees : Nat), 0 < fees →
    (fee_ratio (fees) (0)) = 2000 := by
  intro fees hpos
  cases fees with
  | zero => omega
  | succ p => rfl

theorem fee_ratio_le_max : ∀ (fees il : Nat),
    fee_ratio fees il ≤ 2000 := by
  intro fees il
  cases il with
  | zero =>
      cases fees with
      | zero => simp [fee_ratio, fee_ratio_zero]
      | succ f => simp [fee_ratio, fee_ratio_zero]
  | succ p =>
      unfold fee_ratio fee_ratio_nz
      exact Nat.min_le_right (fees / (p + 1)) 2000

/-- `fee_known` is the datapi-only measured flag, pure passthrough. -/
theorem fee_known_iff : ∀ (datapi : Bool),
    (fee_known (datapi)) = datapi := by
  intro datapi
  rfl

theorem fee_known_datapi_true : (fee_known (true)) = true := by decide

theorem fee_known_non_datapi_false : (fee_known (false)) = false := by decide

/-- `position_closable`: closable iff exit is not blocked and no liquidity
remains; `booked_closed` is the same predicate. -/
theorem position_closable_iff : ∀ (exitBlocked liquidityRemaining : Bool),
    (position_closable (exitBlocked) (liquidityRemaining)) =
      (!exitBlocked && !liquidityRemaining) := by
  intro exitBlocked liquidityRemaining
  rfl

theorem booked_closed_iff_position_closable : ∀ (exitBlocked liquidityRemaining : Bool),
    (booked_closed (exitBlocked) (liquidityRemaining)) =
      (position_closable (exitBlocked) (liquidityRemaining)) := by
  intro exitBlocked liquidityRemaining
  rfl

/-! ## Paper-only shadow hedge (#493) -/

theorem hedged_net_pnl_c_identity : ∀ (lp hr hu fn hc : Int),
    (hedged_net_pnl_c (some lp) (some hr) (some hu) (some fn) (some hc)) =
      some (lp + hr + hu + fn - hc) := by
  intro lp hr hu fn hc
  rfl

theorem hedged_net_iff_all_known : ∀ (lp hr hu fn hc : Option Int),
    ((hedged_net_pnl_c (lp) (hr) (hu) (fn) (hc)).isSome) =
      (lp.isSome && (hr.isSome && (hu.isSome && (fn.isSome && hc.isSome)))) := by
  intro lp hr hu fn hc
  cases lp with
  | none => simp [hedged_net_pnl_c]
  | some a =>
      cases hr with
      | none => simp [hedged_net_pnl_c]
      | some b =>
          cases hu with
          | none => simp [hedged_net_pnl_c]
          | some c =>
              cases fn with
              | none => simp [hedged_net_pnl_c]
              | some d =>
                  cases hc with
                  | none => simp [hedged_net_pnl_c]
                  | some e => simp [hedged_net_pnl_c]

theorem hedged_net_none_if_any_missing : ∀ (lp hr hu fn hc : Option Int),
    (lp = none ∨ hr = none ∨ hu = none ∨ fn = none ∨ hc = none) →
      hedged_net_pnl_c lp hr hu fn hc = none := by
  intro lp hr hu fn hc h
  rcases h with h | h | h | h | h <;> subst h <;> simp [hedged_net_pnl_c]

theorem hedge_shadow_active_iff : ∀ (enabled paper : Bool),
    hedge_shadow_active enabled paper = (enabled && paper) := by
  intro enabled paper
  rfl

theorem hedge_shadow_active_never_live : ∀ (enabled : Bool),
    hedge_shadow_active enabled false = false := by
  intro enabled
  cases enabled <;> rfl

theorem hedge_shadow_active_disabled_never : ∀ (paper : Bool),
    hedge_shadow_active false paper = false := by
  intro paper
  cases paper <;> rfl

theorem hedge_shadow_active_paper_enabled : hedge_shadow_active true true = true := by
  decide

theorem target_short_qty_no_overhedge_le : ∀ (qty ratio : Nat),
    target_short_qty_no_overhedge qty ratio ≤ qty := by
  intro qty ratio
  unfold target_short_qty_no_overhedge
  by_cases h0 : ratio = 0
  · simp [h0]
  · by_cases hhi : 10000 < ratio
    · simp [h0, hhi]
    · have hle : ratio ≤ 10000 := by omega
      have hnot : ¬ 10000 < ratio := hhi
      simp [h0, hnot]
      have hmul : qty * ratio ≤ qty * 10000 := Nat.mul_le_mul_left qty hle
      have hdiv : (qty * ratio) / 10000 ≤ (qty * 10000) / 10000 :=
        Nat.div_le_div_right hmul
      have hcancel : (qty * 10000) / 10000 = qty := by
        rw [Nat.mul_comm]
        exact Nat.mul_div_cancel_left qty (by decide : 0 < 10000)
      simpa [hcancel] using hdiv

theorem target_short_qty_no_overhedge_zero_ratio : ∀ (qty : Nat),
    target_short_qty_no_overhedge qty 0 = 0 := by
  intro qty
  rfl

theorem target_short_qty_no_overhedge_invalid_ratio : ∀ (qty ratio : Nat),
    10000 < ratio → target_short_qty_no_overhedge qty ratio = 0 := by
  intro qty ratio hgt
  have h0 : ratio ≠ 0 := by omega
  simp [target_short_qty_no_overhedge, h0, hgt]

theorem target_short_qty_no_overhedge_full_ratio : ∀ (qty : Nat),
    target_short_qty_no_overhedge qty 10000 = qty := by
  intro qty
  have h0 : 10000 ≠ 0 := by decide
  have hhi : ¬ 10000 < 10000 := by decide
  simp [target_short_qty_no_overhedge, h0, hhi]

private theorem option_min_some_left_le : ∀ (x : Nat) (b : Option Nat) (v : Nat),
    option_min (some x) b = some v → v ≤ x := by
  intro x b v h
  cases b with
  | none =>
      simp [option_min] at h
      omega
  | some y =>
      simp [option_min] at h
      rw [← h]
      exact Nat.min_le_left x y

private theorem option_min_some_right_le : ∀ (a : Option Nat) (y v : Nat),
    option_min a (some y) = some v → v ≤ y := by
  intro a y v h
  cases a with
  | none =>
      simp [option_min] at h
      omega
  | some x =>
      simp [option_min] at h
      rw [← h]
      exact Nat.min_le_right x y

theorem hedge_drift_exceeds_iff : ∀ (current target band_bps : Nat),
    hedge_drift_exceeds current target band_bps = true ↔
      (max current target ≠ 0 ∧
        band_bps * max current target < nat_abs_diff current target * 10000) := by
  intro current target band_bps
  unfold hedge_drift_exceeds
  by_cases h : max current target = 0
  · simp [h]
  · simp [h]

theorem hedge_drift_exceeds_strict_boundary_holds :
    hedge_drift_exceeds 90 100 1000 = false := by decide

theorem hedge_drift_exceeds_beyond_boundary_fires :
    hedge_drift_exceeds 89 100 1000 = true := by decide

theorem hedge_trade_cost_c_monotone : ∀ (n1 n2 fee slip : Nat),
    n1 ≤ n2 → hedge_trade_cost_c n1 fee slip ≤ hedge_trade_cost_c n2 fee slip := by
  intro n1 n2 fee slip hle
  unfold hedge_trade_cost_c
  exact Nat.div_le_div_right (Nat.mul_le_mul_right (fee + slip) hle)

theorem hedge_trade_cost_c_zero_rates : ∀ (notional : Nat),
    hedge_trade_cost_c notional 0 0 = 0 := by
  intro notional
  simp [hedge_trade_cost_c]

theorem hedge_rebalance_trigger_flat_false : ∀ (mark band min_notional : Nat),
    hedge_rebalance_trigger 0 0 mark band min_notional = false := by
  intro mark band min_notional
  simp [hedge_rebalance_trigger]

theorem hedge_rebalance_close_bypasses_min_notional :
    ∀ (current mark band min_notional : Nat),
      0 < current →
      hedge_drift_exceeds current 0 band = true →
      hedge_rebalance_trigger current 0 mark band min_notional = true := by
  intro current mark band min_notional hpos hdrift
  have hc : current ≠ 0 := by omega
  simp [hedge_rebalance_trigger, hc, hdrift, hpos]

theorem hedge_rebalance_trigger_requires_drift :
    ∀ (current target mark band min_notional : Nat),
      hedge_rebalance_trigger current target mark band min_notional = true →
      hedge_drift_exceeds current target band = true := by
  intro current target mark band min_notional h
  cases hd : hedge_drift_exceeds current target band with
  | true => rfl
  | false =>
      simp [hedge_rebalance_trigger, hd] at h

theorem hedge_rebalance_cost_and_trigger_trigger_eq :
    ∀ (current target mark band fee slip min_notional : Nat),
      (hedge_rebalance_cost_and_trigger current target mark band fee slip min_notional).1 =
        hedge_rebalance_trigger current target mark band min_notional := by
  intro current target mark band fee slip min_notional
  rfl

theorem hedge_rebalance_cost_and_trigger_no_trigger_zero_cost :
    ∀ (current target mark band fee slip min_notional : Nat),
      hedge_rebalance_trigger current target mark band min_notional = false →
      (hedge_rebalance_cost_and_trigger current target mark band fee slip min_notional).2 =
        0 := by
  intro current target mark band fee slip min_notional h
  simp [hedge_rebalance_cost_and_trigger, h]

/-! ## #490/#491 merged invariants -/

theorem ta_pnl_gate_min_unknown_false : ∀ (neg : Bool) (mag min_c : Nat),
    ta_pnl_gate_min false neg mag min_c = false := by
  intro neg mag min_c
  rfl

theorem ta_pnl_gate_min_negative_fails : ∀ (known : Bool) (mag min_c : Nat),
    0 < mag → ta_pnl_gate_min known true mag min_c = false := by
  intro known mag min_c hpos
  have hd : decide (0 < mag) = true := decide_eq_true hpos
  simp [ta_pnl_gate_min, hd]

theorem ta_pnl_gate_min_positive_buffer_blocks_below :
    ∀ (known : Bool) (mag min_c : Nat),
      0 < min_c → mag < min_c → ta_pnl_gate_min known false mag min_c = false := by
  intro known mag min_c hpos hlt
  have hd : decide (min_c ≤ mag) = false := decide_eq_false (by omega)
  simp [ta_pnl_gate_min, hd]

theorem ta_pnl_gate_min_at_buffer_passes : ∀ (known : Bool) (buf : Nat),
    ta_pnl_gate_min known false buf buf = known := by
  intro known buf
  simp [ta_pnl_gate_min]

theorem ta_pnl_gate_min_zero_buffer_matches_legacy :
    ∀ (known : Bool) (neg : Bool) (mag : Nat),
      ta_pnl_gate_min known neg mag 0 =
        ta_pnl_gate known (ta_signed_loss_c neg mag) := by
  intro known neg mag
  cases known with
  | false => rfl
  | true =>
      cases neg with
      | false => simp [ta_pnl_gate_min, ta_signed_loss_c, ta_pnl_gate, ta_nonnegative]
      | true =>
          cases mag with
          | zero => simp [ta_pnl_gate_min, ta_signed_loss_c, ta_pnl_gate, ta_nonnegative]
          | succ m => simp [ta_pnl_gate_min, ta_signed_loss_c, ta_pnl_gate, ta_nonnegative]

private theorem stable_fold_isSome_of_mem :
    ∀ (tvl_c : Nat) (windows : List (Nat × Option Nat)) (factor r : Nat),
      (factor, some r) ∈ windows →
      (stable_fold tvl_c windows).isSome = true := by
  intro tvl windows
  induction windows with
  | nil =>
      intro factor r hmem
      simp at hmem
  | cons head rest ih =>
      intro factor r hmem
      rcases List.mem_cons.mp hmem with heq | htail
      · cases heq
        unfold stable_fold
        cases stable_fold tvl rest with
        | none => simp [option_min, window_daily_c]
        | some v => simp [option_min, window_daily_c]
      · obtain ⟨hf, hw⟩ := head
        obtain ⟨hv, hhs⟩ : ∃ v, stable_fold tvl rest = some v := by
          have hs := ih factor r htail
          cases hrest : stable_fold tvl rest with
          | none => rw [hrest] at hs; simp at hs
          | some v => exact ⟨v, rfl⟩
        unfold stable_fold
        cases hw with
        | none =>
            simp [window_daily_c, option_min, hhs]
        | some q =>
            rw [hhs]
            simp [window_daily_c, option_min]

private theorem stable_fold_bound :
    ∀ (tvl_c : Nat) (windows : List (Nat × Option Nat)) (factor r v : Nat),
      (factor, some r) ∈ windows →
      stable_fold tvl_c windows = some v →
      v ≤ (r * tvl_c * factor) / 10000 := by
  intro tvl windows
  induction windows with
  | nil =>
      intro factor r v hmem
      simp at hmem
  | cons head rest ih =>
      intro factor r v hmem h
      rcases List.mem_cons.mp hmem with heq | htail
      · cases heq
        unfold stable_fold at h
        exact option_min_some_left_le _ (stable_fold tvl rest) v h
      · obtain ⟨hf, hw⟩ := head
        cases hw with
        | none =>
            unfold stable_fold at h
            simp [window_daily_c, option_min] at h
            exact ih factor r v htail h
        | some q =>
            unfold stable_fold at h
            have hs := stable_fold_isSome_of_mem tvl rest factor r htail
            cases hrest : stable_fold tvl rest with
            | none =>
                rw [hrest] at hs
                simp at hs
            | some y =>
                rw [hrest] at h
                have hvle : v ≤ y := option_min_some_right_le _ y v h
                have hyle := ih factor r y htail hrest
                exact Nat.le_trans hvle hyle

theorem stable_daily_fees_zero_tvl_none :
    ∀ (w30 w1h w2h w4h w12h w24h : Option Nat),
      stable_daily_fees 0 w30 w1h w2h w4h w12h w24h = none := by
  intro w30 w1h w2h w4h w12h w24h
  simp [stable_daily_fees]

theorem stable_daily_fees_all_unknown_none : ∀ (tvl_c : Nat),
    stable_daily_fees tvl_c none none none none none none = none := by
  intro tvl_c
  by_cases h : tvl_c = 0
  · simp [stable_daily_fees, h]
  · unfold stable_daily_fees
    simp [h, stable_fold, window_daily_c, option_min]

theorem stable_daily_fees_nonnegative :
    ∀ (tvl_c : Nat) (w30 w1h w2h w4h w12h w24h : Option Nat) (v : Nat),
      stable_daily_fees tvl_c w30 w1h w2h w4h w12h w24h = some v → 0 ≤ v := by
  intro tvl_c w30 w1h w2h w4h w12h w24h v _h
  exact Nat.zero_le v

private def stable_windows (w30 w1h w2h w4h w12h w24h : Option Nat) :
    List (Nat × Option Nat) :=
  [(48, w30), (24, w1h), (12, w2h), (6, w4h), (2, w12h), (1, w24h)]

private theorem stable_windows_30m_mem (r : Nat) (w1h w2h w4h w12h w24h : Option Nat) :
    (48, some r) ∈ stable_windows (some r) w1h w2h w4h w12h w24h := by
  simp [stable_windows]

private theorem stable_windows_1h_mem (w30 : Option Nat) (r : Nat)
    (w2h w4h w12h w24h : Option Nat) :
    (24, some r) ∈ stable_windows w30 (some r) w2h w4h w12h w24h := by
  simp [stable_windows]

private theorem stable_windows_2h_mem (w30 w1h : Option Nat) (r : Nat)
    (w4h w12h w24h : Option Nat) :
    (12, some r) ∈ stable_windows w30 w1h (some r) w4h w12h w24h := by
  simp [stable_windows]

private theorem stable_windows_4h_mem (w30 w1h w2h : Option Nat) (r : Nat)
    (w12h w24h : Option Nat) :
    (6, some r) ∈ stable_windows w30 w1h w2h (some r) w12h w24h := by
  simp [stable_windows]

private theorem stable_windows_12h_mem (w30 w1h w2h w4h : Option Nat) (r : Nat)
    (w24h : Option Nat) :
    (2, some r) ∈ stable_windows w30 w1h w2h w4h (some r) w24h := by
  simp [stable_windows]

private theorem stable_windows_24h_mem (w30 w1h w2h w4h w12h : Option Nat) (r : Nat) :
    (1, some r) ∈ stable_windows w30 w1h w2h w4h w12h (some r) := by
  simp [stable_windows]

private theorem stable_daily_fees_eq_fold (tvl_c : Nat)
    (w30 w1h w2h w4h w12h w24h : Option Nat) (h : tvl_c ≠ 0) :
    stable_daily_fees tvl_c w30 w1h w2h w4h w12h w24h =
      stable_fold tvl_c (stable_windows w30 w1h w2h w4h w12h w24h) := by
  unfold stable_daily_fees
  simp [h, stable_windows]

theorem stable_daily_fees_le_30m_window :
    ∀ (tvl_c r v : Nat) (w1h w2h w4h w12h w24h : Option Nat),
      stable_daily_fees tvl_c (some r) w1h w2h w4h w12h w24h = some v →
      v ≤ (r * tvl_c * 48) / 10000 := by
  intro tvl_c r v w1h w2h w4h w12h w24h h
  by_cases ht : tvl_c = 0
  · simp [stable_daily_fees, ht] at h
  · rw [stable_daily_fees_eq_fold tvl_c (some r) w1h w2h w4h w12h w24h ht] at h
    exact stable_fold_bound tvl_c _ 48 r v (stable_windows_30m_mem r w1h w2h w4h w12h w24h) h

theorem stable_daily_fees_le_1h_window :
    ∀ (tvl_c r v : Nat) (w30 w2h w4h w12h w24h : Option Nat),
      stable_daily_fees tvl_c w30 (some r) w2h w4h w12h w24h = some v →
      v ≤ (r * tvl_c * 24) / 10000 := by
  intro tvl_c r v w30 w2h w4h w12h w24h h
  by_cases ht : tvl_c = 0
  · simp [stable_daily_fees, ht] at h
  · rw [stable_daily_fees_eq_fold tvl_c w30 (some r) w2h w4h w12h w24h ht] at h
    exact stable_fold_bound tvl_c _ 24 r v (stable_windows_1h_mem w30 r w2h w4h w12h w24h) h

theorem stable_daily_fees_le_2h_window :
    ∀ (tvl_c r v : Nat) (w30 w1h w4h w12h w24h : Option Nat),
      stable_daily_fees tvl_c w30 w1h (some r) w4h w12h w24h = some v →
      v ≤ (r * tvl_c * 12) / 10000 := by
  intro tvl_c r v w30 w1h w4h w12h w24h h
  by_cases ht : tvl_c = 0
  · simp [stable_daily_fees, ht] at h
  · rw [stable_daily_fees_eq_fold tvl_c w30 w1h (some r) w4h w12h w24h ht] at h
    exact stable_fold_bound tvl_c _ 12 r v (stable_windows_2h_mem w30 w1h r w4h w12h w24h) h

theorem stable_daily_fees_le_4h_window :
    ∀ (tvl_c r v : Nat) (w30 w1h w2h w12h w24h : Option Nat),
      stable_daily_fees tvl_c w30 w1h w2h (some r) w12h w24h = some v →
      v ≤ (r * tvl_c * 6) / 10000 := by
  intro tvl_c r v w30 w1h w2h w12h w24h h
  by_cases ht : tvl_c = 0
  · simp [stable_daily_fees, ht] at h
  · rw [stable_daily_fees_eq_fold tvl_c w30 w1h w2h (some r) w12h w24h ht] at h
    exact stable_fold_bound tvl_c _ 6 r v (stable_windows_4h_mem w30 w1h w2h r w12h w24h) h

theorem stable_daily_fees_le_12h_window :
    ∀ (tvl_c r v : Nat) (w30 w1h w2h w4h w24h : Option Nat),
      stable_daily_fees tvl_c w30 w1h w2h w4h (some r) w24h = some v →
      v ≤ (r * tvl_c * 2) / 10000 := by
  intro tvl_c r v w30 w1h w2h w4h w24h h
  by_cases ht : tvl_c = 0
  · simp [stable_daily_fees, ht] at h
  · rw [stable_daily_fees_eq_fold tvl_c w30 w1h w2h w4h (some r) w24h ht] at h
    exact stable_fold_bound tvl_c _ 2 r v (stable_windows_12h_mem w30 w1h w2h w4h r w24h) h

theorem stable_daily_fees_le_24h_window :
    ∀ (tvl_c r v : Nat) (w30 w1h w2h w4h w12h : Option Nat),
      stable_daily_fees tvl_c w30 w1h w2h w4h w12h (some r) = some v →
      v ≤ (r * tvl_c * 1) / 10000 := by
  intro tvl_c r v w30 w1h w2h w4h w12h h
  by_cases ht : tvl_c = 0
  · simp [stable_daily_fees, ht] at h
  · rw [stable_daily_fees_eq_fold tvl_c w30 w1h w2h w4h w12h (some r) ht] at h
    exact stable_fold_bound tvl_c _ 1 r v (stable_windows_24h_mem w30 w1h w2h w4h w12h r) h

theorem scale_entry_legs_zero_anchor_none : ∀ (x y : Nat),
    scale_entry_legs x y 0 = none := by
  intro x y
  simp [scale_entry_legs]

theorem scale_entry_legs_zero_total_none : ∀ (anchor : Nat),
    scale_entry_legs 0 0 anchor = none := by
  intro anchor
  unfold scale_entry_legs
  by_cases ha : anchor = 0
  · simp [ha]
  · simp [ha]

theorem scale_entry_legs_zero_totals_none : ∀ (x y anchor : Nat),
    x + y = 0 → scale_entry_legs x y anchor = none := by
  intro x y anchor htot
  have hx : x = 0 := by omega
  have hy : y = 0 := by omega
  subst hx
  subst hy
  exact scale_entry_legs_zero_total_none anchor

theorem scale_entry_legs_single_sided_x_zero : ∀ (y anchor : Nat),
    0 < anchor →
      scale_entry_legs 0 y anchor =
        (if y = 0 then none else some (0, anchor)) := by
  intro y anchor ha
  unfold scale_entry_legs
  by_cases hy : y = 0
  · simp [hy]
  · simp [hy]
    omega

theorem scale_entry_legs_single_sided_y_zero : ∀ (x anchor : Nat),
    0 < anchor → 0 < x →
      scale_entry_legs x 0 anchor = some (anchor, 0) := by
  intro x anchor ha hx
  have hx0 : x ≠ 0 := by omega
  unfold scale_entry_legs
  simp [hx0]
  omega

theorem scale_entry_legs_conserves_anchor :
    ∀ (x y anchor sx sy : Nat),
      scale_entry_legs x y anchor = some (sx, sy) →
        sx + sy = anchor := by
  intro x y anchor sx sy h
  unfold scale_entry_legs at h
  by_cases ha : anchor = 0
  · simp [ha] at h
  · by_cases htot : x + y = 0
    · simp [ha, htot] at h
    · by_cases hx : x = 0
      · simp [ha, hx] at h
        have hsx : sx = 0 := h.2.1.symm
        have hsy : sy = anchor := h.2.2.symm
        omega
      · by_cases hy : y = 0
        · simp [ha, hx, hy] at h
          have hsx : sx = anchor := h.1.symm
          have hsy : sy = 0 := h.2.symm
          omega
        · simp [ha, hx, hy] at h
          have hsx : sx = (x * anchor) / (x + y) := h.1.symm
          have hsy : sy = anchor - (x * anchor) / (x + y) := h.2.symm
          have hle : (x * anchor) / (x + y) ≤ anchor := by
            have hxle : x ≤ x + y := Nat.le_add_right x y
            have hmul : x * anchor ≤ (x + y) * anchor :=
              Nat.mul_le_mul_right anchor hxle
            have hdiv : (x * anchor) / (x + y) ≤ ((x + y) * anchor) / (x + y) :=
              Nat.div_le_div_right hmul
            have hcancel : ((x + y) * anchor) / (x + y) = anchor :=
              Nat.mul_div_cancel_left anchor (by omega : 0 < x + y)
            simpa [hcancel] using hdiv
          rw [hsx, hsy]
          omega

theorem hot_window_depth_band_empty_invalid_guard_false :
    ∀ (max_present : Bool) (e mn mx : Int) (sh : Nat),
      hot_window_depth_band_empty false max_present e mn mx sh = false := by
  intro max_present e mn mx sh
  simp [hot_window_depth_band_empty]

theorem hot_window_depth_band_empty_share_ceiling_below_min :
    ∀ (max_present : Bool) (e mn mx : Int) (sh : Nat),
      e * 10000 < mn * (Int.ofNat sh) →
      hot_window_depth_band_empty true max_present e mn mx sh = true := by
  intro max_present e mn mx sh h
  simp [hot_window_depth_band_empty]
  exact Or.inl h

theorem hot_window_depth_band_empty_max_below_min :
    ∀ (e mn mx : Int) (sh : Nat),
      ¬ (e * 10000 < mn * (Int.ofNat sh)) → mx < mn →
      hot_window_depth_band_empty true true e mn mx sh = true := by
  intro e mn mx sh _hnot hmax
  simp [hot_window_depth_band_empty]
  exact Or.inr hmax

theorem hot_window_depth_band_empty_nonempty_false :
    ∀ (e mn mx : Int) (sh : Nat),
      ¬ (e * 10000 < mn * (Int.ofNat sh)) → ¬ (mx < mn) →
      hot_window_depth_band_empty true true e mn mx sh = false := by
  intro e mn mx sh hnot hmax
  simp [hot_window_depth_band_empty, hmax]
  exact Int.not_lt.mp hnot

theorem needs_hot_window_stats_refresh_null_false :
    ∀ (now max_age : Nat),
      needs_hot_window_stats_refresh false 0 now max_age = false := by
  intro now max_age
  rfl

theorem needs_hot_window_stats_refresh_boundary_false :
    ∀ (observed_at max_age : Nat),
      needs_hot_window_stats_refresh true observed_at (observed_at + max_age) max_age = false := by
  intro observed_at max_age
  simp [needs_hot_window_stats_refresh]

theorem needs_hot_window_stats_refresh_one_ms_over_true :
    ∀ (observed_at max_age : Nat),
      needs_hot_window_stats_refresh true observed_at (observed_at + max_age + 1) max_age = true := by
  intro observed_at max_age
  simp [needs_hot_window_stats_refresh]

theorem needs_hot_window_stats_refresh_future_observed_false :
    ∀ (observed_at now max_age : Nat),
      now ≤ observed_at →
      needs_hot_window_stats_refresh true observed_at now max_age = false := by
  intro observed_at now max_age hle
  have hnot : ¬ (observed_at + max_age < now) := by omega
  simp [needs_hot_window_stats_refresh, hnot]

theorem resolve_universe_page_size_cap :
    ∀ (active_floor : Nat) (configured_positive : Bool) (configured_floor expected : Nat),
      resolve_universe_page_size active_floor configured_positive configured_floor expected ≤ 1000 := by
  intro active cp cf expected
  unfold resolve_universe_page_size
  split
  · exact Nat.min_le_left 1000 (max 1 cf)
  · exact Nat.min_le_left 1000 (max 100 (ceil_div (max 150 (active * 3)) (max 1 expected)))

theorem resolve_universe_page_size_configured_bounded :
    ∀ (active_floor configured_floor expected : Nat),
      1 ≤ resolve_universe_page_size active_floor true configured_floor expected ∧
        resolve_universe_page_size active_floor true configured_floor expected ≤ 1000 := by
  intro active cf expected
  constructor
  · unfold resolve_universe_page_size
    simp
    rw [Nat.le_min]
    exact ⟨by decide, Nat.le_max_left 1 cf⟩
  · exact resolve_universe_page_size_cap active true cf expected

theorem resolve_universe_page_size_derived_bounded :
    ∀ (active_floor configured_floor expected : Nat),
      100 ≤ resolve_universe_page_size active_floor false configured_floor expected ∧
        resolve_universe_page_size active_floor false configured_floor expected ≤ 1000 := by
  intro active cf expected
  constructor
  · unfold resolve_universe_page_size
    simp
    rw [Nat.le_min]
    exact ⟨by decide, Nat.le_max_left 100 (ceil_div (max 150 (active * 3)) (max 1 expected))⟩
  · exact resolve_universe_page_size_cap active false cf expected

theorem resolve_universe_page_size_concrete_floor : (resolve_universe_page_size 30 false 0 1) = 150 := by decide

theorem resolve_universe_page_size_concrete_cap : (resolve_universe_page_size 500 false 0 1) = 1000 := by decide

theorem resolve_universe_page_size_concrete_configured : (resolve_universe_page_size 30 true 250 7) = 250 := by decide

/-! ## Wave 3 / Wave 4 merged invariants (#504 / #506 / #509 / #511 / #514)

Universal laws over the kernels above: time-in-range bounds + monotonicity,
the 70-bin single-position ceiling, slot-aware sizing bounds, the priority-fee
hard cap, compound headroom/target caps, the paper liquid-fee conservation
identity, the 4-part PnL decomposition identity, B1 equity conservation, and
Token-2022 dangerous-extension rejection soundness (fail-closed). -/

theorem time_in_range_zero_age : ∀ (oor : Nat), time_in_range_bps 0 oor = none := by
  intro oor
  rfl

theorem time_in_range_bounded :
    ∀ (age oor p : Nat), time_in_range_bps age oor = some p → p ≤ 10000 := by
  intro age oor p h
  match age with
  | 0 => simp [time_in_range_bps] at h
  | k + 1 =>
      simp only [time_in_range_bps] at h
      injection h with hp
      rw [← hp]
      have hle : ((k + 1) - oor) ≤ k + 1 := Nat.sub_le _ _
      have hmul : ((k + 1) - oor) * 10000 ≤ (k + 1) * 10000 :=
        Nat.mul_le_mul_right 10000 hle
      have hdiv : ((k + 1) - oor) * 10000 / (k + 1) ≤ (k + 1) * 10000 / (k + 1) :=
        Nat.div_le_div_right hmul
      have hcancel : (k + 1) * 10000 / (k + 1) = 10000 :=
        Nat.mul_div_cancel_left 10000 (by omega)
      omega

/-- More in-range time (a shorter out-of-range stint) never lowers the percent. -/
theorem time_in_range_mono :
    ∀ (age oor₁ oor₂ p q : Nat),
      time_in_range_bps age oor₁ = some p →
        time_in_range_bps age oor₂ = some q → oor₂ ≤ oor₁ → p ≤ q := by
  intro age oor₁ oor₂ p q h₁ h₂ hle
  match age with
  | 0 => simp [time_in_range_bps] at h₁
  | k + 1 =>
      simp only [time_in_range_bps] at h₁ h₂
      injection h₁ with hp
      injection h₂ with hq
      rw [← hp, ← hq]
      exact Nat.div_le_div_right
        (Nat.mul_le_mul_right 10000 (Nat.sub_le_sub_left hle (k + 1)))

/-- A zero-length OOR stint reads full time in range. -/
theorem time_in_range_no_stint :
    ∀ (age : Nat), time_in_range_bps (age + 1) 0 = some 10000 := by
  intro age
  simp only [time_in_range_bps]
  rw [Nat.sub_zero]
  exact congrArg some (Nat.mul_div_cancel_left 10000 (by omega))

/-- An OOR stint at least as long as the age floors at 0. -/
theorem time_in_range_full_stint :
    ∀ (age oor : Nat), 0 < age → age ≤ oor → time_in_range_bps age oor = some 0 := by
  intro age oor hpos hle
  match age with
  | 0 => omega
  | k + 1 =>
      simp only [time_in_range_bps]
      have hzero : (k + 1) - oor = 0 := Nat.sub_eq_zero_of_le hle
      rw [hzero]
      simp

theorem range_half_cap_le_ceiling :
    ∀ (maxFullRangeBins : Nat), range_half_cap maxFullRangeBins ≤ 34 := by
  intro m
  unfold range_half_cap max_single_position_half_width max_single_position_width_bins
  exact Nat.min_le_right _ _

theorem range_half_cap_le_risk_half :
    ∀ (maxFullRangeBins : Nat), range_half_cap maxFullRangeBins ≤ max 1 (maxFullRangeBins / 2) := by
  intro m
  unfold range_half_cap
  exact Nat.min_le_left _ _

theorem range_half_width_bins_le_cap :
    ∀ (base stddev ref maxFull coverage : Nat),
      range_half_width_bins base stddev ref maxFull coverage ≤ range_half_cap maxFull := by
  intro base stddev ref maxFull coverage
  unfold range_half_width_bins
  exact Nat.min_le_left _ _

/-- The venue ceiling: no resolved half-width — however it was requested — can
span more than 69 bins, one bin under the 70-bin single-position cap. -/
theorem range_total_width_within_ceiling :
    ∀ (base stddev ref maxFull coverage : Nat),
      range_total_width_bins (range_half_width_bins base stddev ref maxFull coverage) < 70 := by
  intro base stddev ref maxFull coverage
  unfold range_total_width_bins
  have h1 := range_half_width_bins_le_cap base stddev ref maxFull coverage
  have h2 := range_half_cap_le_ceiling maxFull
  omega

theorem range_total_width_positive :
    ∀ (half : Nat), 0 < range_total_width_bins half := by
  intro half
  unfold range_total_width_bins
  omega

/-- The resolved half-width is never narrower than the effective floor. -/
theorem range_half_width_bins_ge_floor :
    ∀ (base stddev ref maxFull coverage : Nat),
      min 5 (range_half_cap maxFull) ≤ range_half_width_bins base stddev ref maxFull coverage := by
  intro base stddev ref maxFull coverage
  unfold range_half_width_bins
  dsimp only
  refine Nat.le_min.mpr ⟨?_, ?_⟩
  · exact Nat.min_le_right _ _
  · exact Nat.le_max_left _ _

theorem range_multiplier_milli_clamped :
    ∀ (stddev ref : Nat),
      500 ≤ range_multiplier_milli stddev ref ∧ range_multiplier_milli stddev ref ≤ 2000 := by
  intro stddev ref
  unfold range_multiplier_milli
  split
  · exact ⟨by decide, by decide⟩
  · split
    · exact ⟨by decide, by decide⟩
    · constructor
      · exact Nat.le_min.mpr ⟨by decide, Nat.le_max_left _ _⟩
      · exact Nat.min_le_left _ _

private theorem slot_size_go_le_spendable (sp m cap e : Nat) :
    ∀ n : Nat, slot_size_go sp m cap e n ≤ sp := by
  intro n
  induction n with
  | zero => exact Nat.zero_le _
  | succ k ih =>
      unfold slot_size_go
      dsimp only
      split
      · exact Nat.le_trans (Nat.min_le_left _ _) (Nat.div_le_self _ _)
      · split
        · exact Nat.zero_le _
        · exact ih

private theorem slot_size_go_le_cap (sp m cap e : Nat) :
    ∀ n : Nat, slot_size_go sp m cap e n ≤ cap := by
  intro n
  induction n with
  | zero => exact Nat.zero_le _
  | succ k ih =>
      unfold slot_size_go
      dsimp only
      split
      · exact Nat.le_trans (Nat.min_le_right _ _) (Nat.min_le_left _ _)
      · split
        · exact Nat.zero_le _
        · exact ih

private theorem slot_size_go_le_max (sp m cap e : Nat) :
    ∀ n : Nat, slot_size_go sp m cap e n ≤ e := by
  intro n
  induction n with
  | zero => exact Nat.zero_le _
  | succ k ih =>
      unfold slot_size_go
      dsimp only
      split
      · exact Nat.le_trans (Nat.min_le_right _ _) (Nat.min_le_right _ _)
      · split
        · exact Nat.zero_le _
        · exact ih

theorem slot_aware_size_le_wallet :
    ∀ (wallet gas slots ticket cap maxEntry : Nat),
      slot_aware_size_c wallet gas slots ticket cap maxEntry ≤ wallet - gas := by
  intro wallet gas slots ticket cap maxEntry
  unfold slot_aware_size_c
  exact slot_size_go_le_spendable _ _ _ _ _

theorem slot_aware_size_le_cap :
    ∀ (wallet gas slots ticket cap maxEntry : Nat),
      slot_aware_size_c wallet gas slots ticket cap maxEntry ≤ cap := by
  intro wallet gas slots ticket cap maxEntry
  unfold slot_aware_size_c
  exact slot_size_go_le_cap _ _ _ _ _

theorem slot_aware_size_le_max_entry :
    ∀ (wallet gas slots ticket cap maxEntry : Nat),
      slot_aware_size_c wallet gas slots ticket cap maxEntry ≤ maxEntry := by
  intro wallet gas slots ticket cap maxEntry
  unfold slot_aware_size_c
  exact slot_size_go_le_max _ _ _ _ _

theorem slot_aware_size_never_negative :
    ∀ (wallet gas slots ticket cap maxEntry : Nat),
      0 ≤ slot_aware_size_c wallet gas slots ticket cap maxEntry := by
  intro wallet gas slots ticket cap maxEntry
  exact Nat.zero_le _

theorem slots_to_fill_le_remaining :
    ∀ (spendable remaining ticket : Nat), slots_to_fill spendable remaining ticket ≤ remaining := by
  intro spendable remaining ticket
  unfold slots_to_fill
  split
  · exact Nat.zero_le _
  · split
    · exact Nat.le_refl _
    · exact Nat.min_le_left _ _

/-- The hard priority-fee cap: the worst-case transaction fee implied by the
clamped price never exceeds the configured lamport cap, whatever price the
upstream estimator requested. -/
theorem priority_fee_lamports_le_cap :
    ∀ (cu maxFee requested : Nat),
      priority_fee_lamports cu (priority_fee_micro_lamports cu maxFee requested) ≤ maxFee := by
  intro cu maxFee requested
  unfold priority_fee_lamports priority_fee_micro_lamports
  have hmin : min requested (maxFee * 1000000 / cu) ≤ maxFee * 1000000 / cu :=
    Nat.min_le_right _ _
  have hmul : cu * min requested (maxFee * 1000000 / cu) ≤ cu * (maxFee * 1000000 / cu) :=
    Nat.mul_le_mul_left cu hmin
  have hcancel : cu * (maxFee * 1000000 / cu) ≤ maxFee * 1000000 := by
    rw [Nat.mul_comm]
    exact Nat.div_mul_le_self (maxFee * 1000000) cu
  have h1 : cu * min requested (maxFee * 1000000 / cu) ≤ maxFee * 1000000 :=
    Nat.le_trans hmul hcancel
  have h2 := Nat.div_le_div_right (c := 1000000) h1
  have h3 : maxFee * 1000000 / 1000000 = maxFee := by
    rw [Nat.mul_comm]
    exact Nat.mul_div_cancel_left maxFee (by decide)
  omega

theorem priority_fee_le_requested :
    ∀ (cu maxFee requested : Nat), priority_fee_micro_lamports cu maxFee requested ≤ requested := by
  intro cu maxFee requested
  unfold priority_fee_micro_lamports
  exact Nat.min_le_left _ _

theorem priority_fee_zero_requested :
    ∀ (cu maxFee : Nat), priority_fee_micro_lamports cu maxFee 0 = 0 := by
  intro cu maxFee
  unfold priority_fee_micro_lamports
  exact Nat.min_eq_left (Nat.zero_le _)

theorem compound_headroom_le_cap :
    ∀ (ok : Bool) (portfolio pct exposure : Nat),
      compound_headroom_c ok portfolio pct exposure ≤ portfolio * pct / 10000 := by
  intro ok portfolio pct exposure
  unfold compound_headroom_c
  split
  · exact Nat.zero_le _
  · exact Nat.sub_le _ _

theorem compound_headroom_fail_closed :
    ∀ (portfolio pct exposure : Nat), compound_headroom_c false portfolio pct exposure = 0 := by
  intro portfolio pct exposure
  rfl

theorem compound_target_le_headroom :
    ∀ (fees headroom : Nat), compound_target_c fees headroom ≤ headroom := by
  intro fees headroom
  unfold compound_target_c
  exact Nat.min_le_right _ _

theorem compound_target_le_fees :
    ∀ (fees headroom : Nat), compound_target_c fees headroom ≤ fees := by
  intro fees headroom
  unfold compound_target_c
  exact Nat.min_le_left _ _

/-- A compound top-up never breaches the per-pool allocation cap. -/
theorem compound_target_never_exceeds_cap :
    ∀ (fees portfolio pct exposure : Nat),
      compound_target_c fees (compound_headroom_c true portfolio pct exposure) ≤
        portfolio * pct / 10000 := by
  intro fees portfolio pct exposure
  unfold compound_target_c
  exact Nat.le_trans (Nat.min_le_right _ _)
    (compound_headroom_le_cap true portfolio pct exposure)

/-- No double credit: liquid fee cash plus the compounded share (capped at the
claimed total) reconstructs the claimed total exactly. -/
theorem liquid_fee_cash_conserves :
    ∀ (claimed compounded : Nat), liquid_fee_cash_c claimed compounded + min compounded claimed =
      claimed := by
  intro claimed compounded
  unfold liquid_fee_cash_c
  by_cases h : compounded ≤ claimed
  · rw [Nat.min_eq_left h, Nat.sub_add_cancel h]
  · have hc : claimed ≤ compounded := Nat.le_of_not_ge h
    rw [Nat.min_eq_right hc, Nat.sub_eq_zero_of_le hc, Nat.zero_add]

theorem liquid_fee_cash_le_claimed :
    ∀ (claimed compounded : Nat), liquid_fee_cash_c claimed compounded ≤ claimed := by
  intro claimed compounded
  unfold liquid_fee_cash_c
  exact Nat.sub_le _ _

theorem liquid_fee_cash_fully_compounded :
    ∀ (claimed : Nat), liquid_fee_cash_c claimed claimed = 0 := by
  intro claimed
  unfold liquid_fee_cash_c
  exact Nat.sub_self claimed

theorem decompose_net_identity :
    ∀ (gross il slippage gas : Int),
      decompose_net_c gross il slippage gas = gross + il - slippage - gas := by
  intro gross il slippage gas
  rfl

/-- Componentwise additivity, mirroring `sumPnlDecompositions`. -/
theorem decompose_net_additive :
    ∀ (g₁ i₁ s₁ x₁ g₂ i₂ s₂ x₂ : Int),
      decompose_net_c (g₁ + g₂) (i₁ + i₂) (s₁ + s₂) (x₁ + x₂) =
        decompose_net_c g₁ i₁ s₁ x₁ + decompose_net_c g₂ i₂ s₂ x₂ := by
  intro g₁ i₁ s₁ x₁ g₂ i₂ s₂ x₂
  unfold decompose_net_c
  omega

theorem decompose_net_il_mono :
    ∀ (gross il₁ il₂ slippage gas : Int), il₁ ≤ il₂ →
      decompose_net_c gross il₁ slippage gas ≤ decompose_net_c gross il₂ slippage gas := by
  intro gross il₁ il₂ slippage gas h
  unfold decompose_net_c
  omega

theorem decompose_net_slippage_anti :
    ∀ (gross il slippage₁ slippage₂ gas : Int), slippage₁ ≤ slippage₂ →
      decompose_net_c gross il slippage₂ gas ≤ decompose_net_c gross il slippage₁ gas := by
  intro gross il slippage₁ slippage₂ gas h
  unfold decompose_net_c
  omega

theorem decompose_net_gas_anti :
    ∀ (gross il slippage gas₁ gas₂ : Int), gas₁ ≤ gas₂ →
      decompose_net_c gross il slippage gas₂ ≤ decompose_net_c gross il slippage gas₁ := by
  intro gross il slippage gas₁ gas₂ h
  unfold decompose_net_c
  omega

theorem decompose_net_zero_costs :
    ∀ (gross il : Int), decompose_net_c gross il 0 0 = gross + il := by
  intro gross il
  unfold decompose_net_c
  omega

/-- B1: the equity delta equals the mark delta minus the realized cost. -/
theorem rebalance_equity_delta_decomposes :
    ∀ (size lp cost : Nat), cost ≤ lp →
      rebalance_equity_delta_c size lp cost =
        rebalance_mark_delta_c size lp - (Int.ofNat cost) := by
  intro size lp cost h
  unfold rebalance_equity_delta_c rebalance_mark_delta_c rebalance_new_size_c
  have hsub : Int.ofNat (lp - cost) = Int.ofNat lp - Int.ofNat cost := Int.ofNat_sub h
  rw [hsub]
  omega

/-- B1 no free capital: re-centering never raises equity above the mark. -/
theorem rebalance_post_equity_le_mark :
    ∀ (pre : Int) (size lp cost : Nat),
      rebalance_post_equity_c pre size lp cost ≤ pre + rebalance_mark_delta_c size lp := by
  intro pre size lp cost
  unfold rebalance_post_equity_c rebalance_equity_delta_c rebalance_new_size_c
    rebalance_mark_delta_c
  have hsub : Int.ofNat (lp - cost) ≤ Int.ofNat lp :=
    Int.ofNat_le.mpr (Nat.sub_le _ _)
  omega

/-- B1 on a losing position: post-rebase equity never exceeds pre-rebase equity. -/
theorem rebalance_post_equity_le_pre_of_loss :
    ∀ (pre : Int) (size lp cost : Nat), lp ≤ size →
      rebalance_post_equity_c pre size lp cost ≤ pre := by
  intro pre size lp cost h
  unfold rebalance_post_equity_c rebalance_equity_delta_c rebalance_new_size_c
  have hsub : Int.ofNat (lp - cost) ≤ Int.ofNat size :=
    Int.ofNat_le.mpr (Nat.le_trans (Nat.sub_le _ _) h)
  omega

/-- B1 flat round trip: when the mark is flat the position still loses the
rebalance cost (the loss is never erased by re-basing). -/
theorem rebalance_flat_mark_loses_cost :
    ∀ (size cost : Nat), cost ≤ size →
      rebalance_equity_delta_c size size cost = -(Int.ofNat cost) := by
  intro size cost h
  unfold rebalance_equity_delta_c rebalance_new_size_c
  have hsub : Int.ofNat (size - cost) = Int.ofNat size - Int.ofNat cost := Int.ofNat_sub h
  rw [hsub]
  omega

/-- B1 two-step compounding: two consecutive −10% rebalances carry both losses
and both costs (the pure kernel behind the equity-conservation test). -/
theorem rebalance_two_step_compounds_loss :
    rebalance_post_equity_c
        (rebalance_post_equity_c 1000000 100000 90000 50) 89950 80910 45 =
      980865 := by
  decide

private theorem list_any_of_mem {α : Type} (p : α → Bool) (l : List α) (x : α)
    (hx : x ∈ l) (hp : p x = true) : l.any p = true :=
  List.any_eq_true.mpr ⟨x, hx, hp⟩

private theorem token2022_tlv_rejects_of_mem
    (entries : List (Nat × Bool)) (allow : Bool) (kind : Nat) (flag : Bool)
    (hmem : (kind, flag) ∈ entries) (hforbidden : token2022_entry_rejects kind flag allow = true) :
    token2022_tlv_rejects entries allow = true := by
  unfold token2022_tlv_rejects
  exact list_any_of_mem _ entries _ hmem hforbidden

theorem token2022_permanent_delegate_rejects :
    ∀ (entries : List (Nat × Bool)) (allow flag : Bool),
      (t22_permanent_delegate, flag) ∈ entries →
        token2022_tlv_rejects entries allow = true := by
  intro entries allow flag hmem
  exact token2022_tlv_rejects_of_mem entries allow t22_permanent_delegate flag hmem
    (by cases flag <;> cases allow <;> decide)

theorem token2022_non_transferable_rejects :
    ∀ (entries : List (Nat × Bool)) (allow flag : Bool),
      (t22_non_transferable, flag) ∈ entries →
        token2022_tlv_rejects entries allow = true := by
  intro entries allow flag hmem
  exact token2022_tlv_rejects_of_mem entries allow t22_non_transferable flag hmem
    (by cases flag <;> cases allow <;> decide)

theorem token2022_transfer_hook_rejects :
    ∀ (entries : List (Nat × Bool)) (allow flag : Bool),
      (t22_transfer_hook, flag) ∈ entries →
        token2022_tlv_rejects entries allow = true := by
  intro entries allow flag hmem
  exact token2022_tlv_rejects_of_mem entries allow t22_transfer_hook flag hmem
    (by cases flag <;> cases allow <;> decide)

theorem token2022_frozen_default_rejects :
    ∀ (entries : List (Nat × Bool)) (allow : Bool),
      (t22_default_account_state, true) ∈ entries →
        token2022_tlv_rejects entries allow = true := by
  intro entries allow hmem
  exact token2022_tlv_rejects_of_mem entries allow t22_default_account_state true hmem
    (by cases allow <;> decide)

theorem token2022_pausable_config_rejects :
    ∀ (entries : List (Nat × Bool)) (allow : Bool),
      (t22_pausable_config, true) ∈ entries →
        token2022_tlv_rejects entries allow = true := by
  intro entries allow hmem
  exact token2022_tlv_rejects_of_mem entries allow t22_pausable_config true hmem
    (by cases allow <;> decide)

theorem token2022_live_fee_authority_rejects :
    ∀ (entries : List (Nat × Bool)),
      (t22_transfer_fee_config, true) ∈ entries →
        token2022_tlv_rejects entries false = true := by
  intro entries hmem
  exact token2022_tlv_rejects_of_mem entries false t22_transfer_fee_config true hmem
    (by decide)

/-- Any unsupported/unknown extension type fails closed. -/
theorem token2022_unknown_extension_rejects :
    ∀ (entries : List (Nat × Bool)) (allow flag : Bool) (kind : Nat),
      kind ≠ t22_transfer_fee_config → kind ≠ t22_default_account_state →
        kind ≠ t22_non_transferable → kind ≠ t22_permanent_delegate →
          kind ≠ t22_transfer_hook → kind ≠ t22_pausable_config →
            kind ≠ t22_metadata_pointer → kind ≠ t22_token_metadata →
              (kind, flag) ∈ entries → token2022_tlv_rejects entries allow = true := by
  intro entries allow flag kind h1 h2 h3 h4 h5 h6 h7 h8 hmem
  refine token2022_tlv_rejects_of_mem entries allow kind flag hmem ?_
  unfold token2022_entry_rejects
  rw [ite_eq_right h4, ite_eq_right h3, ite_eq_right h5, ite_eq_right h2,
    ite_eq_right h6, ite_eq_right h1, ite_eq_right h7, ite_eq_right h8]

/-- Benign MetadataPointer metadata extensions are always admitted. -/
theorem token2022_metadata_pointer_accepts :
    ∀ (flag allow : Bool), token2022_entry_rejects t22_metadata_pointer flag allow = false := by
  intro flag allow
  cases flag <;> cases allow <;> decide

/-- Benign TokenMetadata metadata extensions are always admitted. -/
theorem token2022_token_metadata_accepts :
    ∀ (flag allow : Bool), token2022_entry_rejects t22_token_metadata flag allow = false := by
  intro flag allow
  cases flag <;> cases allow <;> decide

/-- The operator fee opt-in exempts only the TransferFeeConfig payload. -/
theorem token2022_fee_opt_in_exempts_fee_config :
    ∀ (flag : Bool), token2022_entry_rejects t22_transfer_fee_config flag true = false := by
  intro flag
  cases flag <;> decide

theorem token2022_fee_opt_in_never_exempts_delegate :
    ∀ (flag : Bool), token2022_entry_rejects t22_permanent_delegate flag true = true := by
  intro flag
  cases flag <;> decide

theorem token2022_undecodable_never_safe :
    ∀ (entries : List (Nat × Bool)) (allow : Bool),
      token2022_screen_safe false entries allow = false := by
  intro entries allow
  rfl

/-- Fail-closed soundness: a safe verdict proves the stream holds no rejecting
entry — a forbidden extension can never be admitted. -/
theorem token2022_safe_implies_no_reject :
    ∀ (decodable : Bool) (entries : List (Nat × Bool)) (allow : Bool),
      token2022_screen_safe decodable entries allow = true →
        token2022_tlv_rejects entries allow = false := by
  intro decodable entries allow h
  unfold token2022_screen_safe at h
  rw [Bool.and_eq_true] at h
  have hleft := h.2
  cases hr : token2022_tlv_rejects entries allow with
  | false => rfl
  | true => rw [hr] at hleft; exact Bool.noConfusion hleft

/-- Any dangerous extension fails the whole mint's screen, whatever the rest of
the stream holds. -/
theorem token2022_forbidden_entry_never_safe :
    ∀ (entries : List (Nat × Bool)) (allow : Bool) (kind : Nat) (flag : Bool),
      (kind, flag) ∈ entries → token2022_entry_rejects kind flag allow = true →
        token2022_screen_safe true entries allow = false := by
  intro entries allow kind flag hmem hforbidden
  unfold token2022_screen_safe
  rw [token2022_tlv_rejects_of_mem entries allow kind flag hmem hforbidden]
  rfl

theorem token2022_benign_stream_safe :
    token2022_screen_safe true
      [(t22_default_account_state, false), (t22_transfer_fee_config, false)] false = true := by
  decide

theorem token2022_delegate_stream_unsafe :
    token2022_screen_safe true
      [(t22_default_account_state, false), (t22_permanent_delegate, false)] false = false := by
  decide

/-! ## #515 merged invariants: stats-source comparability + retry states -/

theorem stats_source_comparable_implies_same_measured :
    ∀ (a b : Nat), stats_source_comparable a b = true →
      a = b ∧ stats_source_measured a = true := by
  intro a b h
  unfold stats_source_comparable at h
  have hpair : stats_source_measured a = true ∧ a = b := by
    simpa using h
  exact ⟨hpair.2, hpair.1⟩

theorem stats_source_comparable_switch_false :
    ∀ (a b : Nat), a ≠ b → stats_source_comparable a b = false := by
  intro a b hne
  unfold stats_source_comparable
  simp [hne]

theorem stats_source_comparable_unknown_false :
    ∀ (b : Nat), stats_source_comparable 0 b = false := by
  intro b
  unfold stats_source_comparable stats_source_measured
  simp

theorem settlement_retry_expired_terminal :
    ∀ (prepared_no_sig transient blockhash_expired_confirmed : Bool),
      settlement_retry_state prepared_no_sig transient true blockhash_expired_confirmed = 0 := by
  intro p t c
  cases p <;> cases t <;> cases c <;> rfl

theorem settlement_retry_deterministic_terminal :
    ∀ (prepared_no_sig expired blockhash_expired_confirmed : Bool),
      settlement_retry_state prepared_no_sig false expired blockhash_expired_confirmed =
        (if expired then 0 else if prepared_no_sig then 2
         else if blockhash_expired_confirmed then 3 else 0) := by
  intro p e c
  cases p <;> cases e <;> cases c <;> rfl

theorem settlement_retry_transient_retryable :
    settlement_retry_state false true false false = 1 := by
  rfl

theorem settlement_retry_prepared_no_sig_not_retryable :
    ∀ (transient expired blockhash_expired_confirmed : Bool),
      settlement_retry_state true transient expired blockhash_expired_confirmed ≠ 1 := by
  intro t e c
  cases t <;> cases e <;> cases c <;> decide

theorem settlement_retry_nonprepared_transient_terminal_boundary :
    ∀ (prepared_no_sig blockhash_expired_confirmed : Bool),
      settlement_retry_state prepared_no_sig true true blockhash_expired_confirmed = 0 := by
  intro p c
  cases p <;> cases c <;> rfl

/-- The confirmed-expiry recovery label (3) fires ONLY on the unexpired,
non-prepared branch with proof — never while the blockhash is unconfirmed.
This is the zero-double-broadcast guard: no retryable state is reachable
without either a transient error or confirmed blockhash expiry. -/
theorem settlement_retry_expiry_recovery_iff :
    ∀ (prepared_no_sig transient expired : Bool),
      settlement_retry_state prepared_no_sig transient expired true = 3 ↔
        prepared_no_sig = false ∧ expired = false := by
  intro p t e
  cases p <;> cases t <;> cases e <;> decide

theorem settlement_retry_unconfirmed_never_recovers :
    ∀ (prepared_no_sig transient expired : Bool),
      settlement_retry_state prepared_no_sig transient expired false ≠ 3 := by
  intro p t e
  cases p <;> cases t <;> cases e <;> decide

/-- Anchoring laws for the parity probes (B1): the measured ids are exactly
1 (datapi) and 2 (geckoterminal); 0 (unmeasured/unknown/heuristic) and any
invalid id above 2 are fail-closed unmeasured, and a measured source is
comparable with itself. -/
theorem stats_source_measured_datapi : stats_source_measured 1 = true := by decide

theorem stats_source_measured_geckoterminal : stats_source_measured 2 = true := by decide

theorem stats_source_measured_unmeasured_false : stats_source_measured 0 = false := by decide

theorem stats_source_measured_invalid_false : stats_source_measured 3 = false := by decide

theorem stats_source_comparable_same_measured :
    ∀ (a : Nat), stats_source_measured a = true → stats_source_comparable a a = true := by
  intro a h
  unfold stats_source_comparable
  simp [h]

/-- The retryable outcome (1) is reached only on the single transient,
unexpired, non-prepared-no-signature branch — every other input terminalizes
(0) or stays prepared (2). Outcome is always one of the three labels. -/
theorem settlement_retry_retryable_iff :
    ∀ (prepared_no_sig transient expired blockhash_expired_confirmed : Bool),
      settlement_retry_state prepared_no_sig transient expired blockhash_expired_confirmed = 1 ↔
        prepared_no_sig = false ∧ transient = true ∧ expired = false ∧
          blockhash_expired_confirmed = false := by
  intro p t e c
  cases p <;> cases t <;> cases e <;> cases c <;> decide

theorem settlement_retry_state_range :
    ∀ (prepared_no_sig transient expired blockhash_expired_confirmed : Bool),
      settlement_retry_state prepared_no_sig transient expired blockhash_expired_confirmed = 0 ∨
        settlement_retry_state prepared_no_sig transient expired blockhash_expired_confirmed = 1 ∨
          settlement_retry_state prepared_no_sig transient expired blockhash_expired_confirmed = 2 ∨
            settlement_retry_state prepared_no_sig transient expired blockhash_expired_confirmed = 3 := by
  intro p t e c
  cases p <;> cases t <;> cases e <;> cases c <;> decide

/-! ## DLMM Pro paper-only scheduled-fee lane -/

private theorem nat_max_le_of_le {a b c : Nat} (ha : a ≤ c) (hb : b ≤ c) : max a b ≤ c := by
  by_cases h : a ≤ b
  · rw [Nat.max_eq_right h]; exact hb
  · have hba : b ≤ a := by omega
    rw [Nat.max_eq_left hba]; exact ha

theorem dlmm_pro_disabled_never_runs : ∀ (p : Bool), (dlmm_pro_paper_runs false p) = false := by
  intro p; rfl

theorem dlmm_pro_live_never_runs : ∀ (e : Bool), (dlmm_pro_paper_runs e false) = false := by
  intro e; cases e <;> rfl

theorem dlmm_pro_runs_iff_both : ∀ (e p : Bool), (dlmm_pro_paper_runs e p) = (e && p) := by
  intro e p; rfl

theorem dlmm_pro_activation_unknown_rejects :
    ∀ (now activation : Nat), dlmm_pro_activation_ready false now activation = false := by
  intro now activation; rfl

theorem dlmm_pro_activation_pre_rejects :
    ∀ (known : Bool) (now activation : Nat),
      now < activation → dlmm_pro_activation_ready known now activation = false := by
  intro known now activation h
  unfold dlmm_pro_activation_ready
  have hnle : ¬ activation ≤ now := by omega
  simp [decide_eq_false_iff_not.mpr hnle]

theorem dlmm_pro_activation_at_boundary_ready :
    ∀ (activation : Nat), dlmm_pro_activation_ready true activation activation = true := by
  intro activation
  unfold dlmm_pro_activation_ready
  simp

theorem dlmm_pro_activation_after_ready :
    ∀ (known : Bool) (now activation : Nat),
      known = true → activation ≤ now → dlmm_pro_activation_ready known now activation = true := by
  intro known now activation hk hle
  unfold dlmm_pro_activation_ready
  subst hk
  simp [hle]

theorem dlmm_pro_breaker_unknown_tripped_rejects :
    ∀ (tripped actions_known actions_disabled : Bool),
      dlmm_pro_breaker_clear false tripped actions_known actions_disabled = false := by
  intro tripped actions_known actions_disabled; simp [dlmm_pro_breaker_clear]

theorem dlmm_pro_breaker_unknown_actions_rejects :
    ∀ (tripped_known tripped actions_disabled : Bool),
      dlmm_pro_breaker_clear tripped_known tripped false actions_disabled = false := by
  intro tripped_known tripped actions_disabled; simp [dlmm_pro_breaker_clear]

theorem dlmm_pro_breaker_tripped_rejects :
    ∀ (tripped_known actions_known actions_disabled : Bool),
      dlmm_pro_breaker_clear tripped_known true actions_known actions_disabled = false := by
  intro tripped_known actions_known actions_disabled; simp [dlmm_pro_breaker_clear]

theorem dlmm_pro_breaker_actions_disabled_rejects :
    ∀ (tripped_known tripped actions_known : Bool),
      dlmm_pro_breaker_clear tripped_known tripped actions_known true = false := by
  intro tripped_known tripped actions_known; simp [dlmm_pro_breaker_clear]

theorem dlmm_pro_breaker_clear_admits :
    dlmm_pro_breaker_clear true false true false = true := by decide

theorem dlmm_pro_access_pre_activation_rejects :
    ∀ (is_active activation_known eligible tripped_known tripped actions_known actions_disabled : Bool)
      (now activation : Nat),
      now < activation →
        dlmm_pro_access_open is_active activation_known eligible tripped_known tripped
          actions_known actions_disabled now activation = false := by
  intro is_active activation_known eligible tripped_known tripped actions_known actions_disabled
    now activation h
  have hnle : ¬ activation ≤ now := by omega
  simp [dlmm_pro_access_open, dlmm_pro_activation_ready, decide_eq_false_iff_not.mpr hnle]

theorem dlmm_pro_access_unknown_activation_rejects :
    ∀ (is_active eligible tripped_known tripped actions_known actions_disabled : Bool)
      (now activation : Nat),
      dlmm_pro_access_open is_active false eligible tripped_known tripped
        actions_known actions_disabled now activation = false := by
  intro is_active eligible tripped_known tripped actions_known actions_disabled now activation
  simp [dlmm_pro_access_open, dlmm_pro_activation_ready]

theorem dlmm_pro_access_inactive_rejects :
    ∀ (activation_known eligible tripped_known tripped actions_known actions_disabled : Bool)
      (now activation : Nat),
      dlmm_pro_access_open false activation_known eligible tripped_known tripped
        actions_known actions_disabled now activation = false := by
  intro activation_known eligible tripped_known tripped actions_known actions_disabled now activation
  simp [dlmm_pro_access_open]

theorem dlmm_pro_access_ineligible_rejects :
    ∀ (is_active activation_known tripped_known tripped actions_known actions_disabled : Bool)
      (now activation : Nat),
      dlmm_pro_access_open is_active activation_known false tripped_known tripped
        actions_known actions_disabled now activation = false := by
  intro is_active activation_known tripped_known tripped actions_known actions_disabled now activation
  simp [dlmm_pro_access_open]

theorem dlmm_pro_access_breaker_tripped_rejects :
    ∀ (is_active activation_known eligible tripped_known actions_known actions_disabled : Bool)
      (now activation : Nat),
      dlmm_pro_access_open is_active activation_known eligible tripped_known true
        actions_known actions_disabled now activation = false := by
  intro is_active activation_known eligible tripped_known actions_known actions_disabled now activation
  simp [dlmm_pro_access_open, dlmm_pro_breaker_clear]

theorem dlmm_pro_access_breaker_unknown_rejects :
    ∀ (is_active activation_known eligible actions_known actions_disabled : Bool)
      (now activation : Nat),
      dlmm_pro_access_open is_active activation_known eligible false false
        actions_known actions_disabled now activation = false := by
  intro is_active activation_known eligible actions_known actions_disabled now activation
  simp [dlmm_pro_access_open, dlmm_pro_breaker_clear]

theorem dlmm_pro_access_actions_disabled_rejects :
    ∀ (is_active activation_known eligible tripped_known tripped actions_known : Bool)
      (now activation : Nat),
      dlmm_pro_access_open is_active activation_known eligible tripped_known tripped
        actions_known true now activation = false := by
  intro is_active activation_known eligible tripped_known tripped actions_known now activation
  simp [dlmm_pro_access_open, dlmm_pro_breaker_clear]

theorem dlmm_pro_access_open_admits :
    dlmm_pro_access_open true true true true false true false 10 5 = true := by decide

theorem dlmm_pro_candidate_pre_activation_rejects :
    ∀ (venue_ok price_ok tick_known schedule_known is_active eligible
        activation_known tripped_known tripped actions_known actions_disabled
        tvl_known volume_pos fee_known age_known : Bool)
      (now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor : Nat),
      now < activation →
        dlmm_pro_candidate_admitted venue_ok price_ok tick_known schedule_known
          is_active eligible activation_known tripped_known tripped actions_known
          actions_disabled tvl_known volume_pos fee_known age_known
          now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor = false := by
  intro venue_ok price_ok tick_known schedule_known is_active eligible
    activation_known tripped_known tripped actions_known actions_disabled
    tvl_known volume_pos fee_known age_known
    now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor h
  have hnle : ¬ activation ≤ now := by omega
  simp [dlmm_pro_candidate_admitted, dlmm_pro_access_open, dlmm_pro_activation_ready,
    decide_eq_false_iff_not.mpr hnle]

theorem dlmm_pro_candidate_unknown_access_rejects :
    ∀ (venue_ok price_ok tick_known schedule_known is_active eligible
        tripped_known tripped actions_known actions_disabled
        tvl_known volume_pos fee_known age_known : Bool)
      (now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor : Nat),
      dlmm_pro_candidate_admitted venue_ok price_ok tick_known schedule_known
        is_active eligible false tripped_known tripped actions_known
        actions_disabled tvl_known volume_pos fee_known age_known
        now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor = false := by
  intro venue_ok price_ok tick_known schedule_known is_active eligible
    tripped_known tripped actions_known actions_disabled
    tvl_known volume_pos fee_known age_known
    now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor
  simp [dlmm_pro_candidate_admitted, dlmm_pro_access_open, dlmm_pro_activation_ready]

theorem dlmm_pro_candidate_breaker_tripped_rejects :
    ∀ (venue_ok price_ok tick_known schedule_known is_active eligible
        activation_known tripped_known actions_known actions_disabled
        tvl_known volume_pos fee_known age_known : Bool)
      (now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor : Nat),
      dlmm_pro_candidate_admitted venue_ok price_ok tick_known schedule_known
        is_active eligible activation_known tripped_known true actions_known
        actions_disabled tvl_known volume_pos fee_known age_known
        now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor = false := by
  intro venue_ok price_ok tick_known schedule_known is_active eligible
    activation_known tripped_known actions_known actions_disabled
    tvl_known volume_pos fee_known age_known
    now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor
  simp [dlmm_pro_candidate_admitted, dlmm_pro_access_open, dlmm_pro_breaker_clear]

theorem dlmm_pro_candidate_tvl_below_floor_rejects :
    dlmm_pro_candidate_admitted true true true true true true true true false true false
      true true true true 10 5 19999 5000 2400 20000 5000 2400 = false := by decide

theorem dlmm_pro_candidate_fee_apr_below_floor_rejects :
    dlmm_pro_candidate_admitted true true true true true true true true false true false
      true true true true 10 5 30000 4999 2400 20000 5000 2400 = false := by decide

theorem dlmm_pro_candidate_age_below_floor_rejects :
    dlmm_pro_candidate_admitted true true true true true true true true false true false
      true true true true 10 5 30000 9000 2399 20000 5000 2400 = false := by decide

theorem dlmm_pro_candidate_all_valid_admits :
    dlmm_pro_candidate_admitted true true true true true true true true false true false
      true true true true 10 5 30000 9000 2400 20000 5000 2400 = true := by decide

theorem dlmm_pro_period_fee_ge_floor :
    ∀ (cliff floor decay k : Nat), floor ≤ dlmm_pro_period_fee cliff floor decay k := by
  intro cliff floor decay k
  unfold dlmm_pro_period_fee
  exact Nat.le_max_left floor (cliff - decay * k)

theorem dlmm_pro_period_fee_le_cliff :
    ∀ (cliff floor decay k : Nat), floor ≤ cliff →
      dlmm_pro_period_fee cliff floor decay k ≤ cliff := by
  intro cliff floor decay k hfloor
  unfold dlmm_pro_period_fee
  exact nat_max_le_of_le hfloor (Nat.sub_le cliff (decay * k))

private theorem dlmm_pro_decay_step_le (decay k : Nat) :
    decay * (k + 1) ≥ decay * k := by
  rw [Nat.mul_succ]
  exact Nat.le_add_right (decay * k) decay

theorem dlmm_pro_period_fee_step_le :
    ∀ (cliff floor decay k : Nat),
      dlmm_pro_period_fee cliff floor decay (k + 1) ≤
        dlmm_pro_period_fee cliff floor decay k := by
  intro cliff floor decay k
  unfold dlmm_pro_period_fee
  have hstep : cliff - decay * (k + 1) ≤ cliff - decay * k :=
    Nat.sub_le_sub_left (dlmm_pro_decay_step_le decay k) cliff
  exact nat_max_le_of_le (Nat.le_max_left floor (cliff - decay * k))
    (Nat.le_trans hstep (Nat.le_max_right floor (cliff - decay * k)))

theorem dlmm_pro_period_fee_antitone :
    ∀ (cliff floor decay k m : Nat), k ≤ m →
      dlmm_pro_period_fee cliff floor decay m ≤
        dlmm_pro_period_fee cliff floor decay k := by
  intro cliff floor decay k m hkm
  induction m with
  | zero =>
      have hk0 : k = 0 := by omega
      subst hk0
      exact Nat.le_refl _
  | succ m ih =>
      by_cases hkm' : k ≤ m
      · exact Nat.le_trans (dlmm_pro_period_fee_step_le cliff floor decay m)
          (ih hkm')
      · have hkm_eq : k = m + 1 := by omega
        subst hkm_eq
        exact Nat.le_refl _

theorem dlmm_pro_period_fee_floor_stable :
    ∀ (cliff floor decay k : Nat),
      dlmm_pro_period_fee cliff floor decay k = floor →
        dlmm_pro_period_fee cliff floor decay (k + 1) = floor := by
  intro cliff floor decay k hk
  unfold dlmm_pro_period_fee at hk ⊢
  have hle : cliff - decay * k ≤ floor := by
    rw [← hk]
    exact Nat.le_max_right floor (cliff - decay * k)
  have hstep : cliff - decay * (k + 1) ≤ cliff - decay * k :=
    Nat.sub_le_sub_left (dlmm_pro_decay_step_le decay k) cliff
  exact Nat.max_eq_left (Nat.le_trans hstep hle)

private theorem dlmm_pro_sum_fee_ge_floor :
    ∀ (cliff floor decay n : Nat),
      n * floor ≤ dlmm_pro_sum_fee cliff floor decay n := by
  intro cliff floor decay n
  induction n with
  | zero => simp [dlmm_pro_sum_fee]
  | succ n ih =>
      unfold dlmm_pro_sum_fee
      have hf := dlmm_pro_period_fee_ge_floor cliff floor decay n
      calc
        (n + 1) * floor = n * floor + floor := Nat.succ_mul n floor
        _ ≤ dlmm_pro_sum_fee cliff floor decay n +
              dlmm_pro_period_fee cliff floor decay n := Nat.add_le_add ih hf
        _ = dlmm_pro_period_fee cliff floor decay n +
              dlmm_pro_sum_fee cliff floor decay n := Nat.add_comm _ _

private theorem dlmm_pro_sum_fee_le_cliff :
    ∀ (cliff floor decay n : Nat), floor ≤ cliff →
      dlmm_pro_sum_fee cliff floor decay n ≤ n * cliff := by
  intro cliff floor decay n hfloor
  induction n with
  | zero => simp [dlmm_pro_sum_fee]
  | succ n ih =>
      unfold dlmm_pro_sum_fee
      have hf := dlmm_pro_period_fee_le_cliff cliff floor decay n hfloor
      calc
        dlmm_pro_period_fee cliff floor decay n +
            dlmm_pro_sum_fee cliff floor decay n
            ≤ cliff + n * cliff := Nat.add_le_add hf ih
        _ = n * cliff + cliff := Nat.add_comm cliff (n * cliff)
        _ = (n + 1) * cliff := (Nat.succ_mul n cliff).symm

theorem dlmm_pro_avg_fee_ge_floor :
    ∀ (cliff floor decay n : Nat), floor ≤ cliff →
      floor ≤ dlmm_pro_avg_fee cliff floor decay (n + 1) := by
  intro cliff floor decay n hfloor
  unfold dlmm_pro_avg_fee
  have hpos : 0 < n + 1 := Nat.succ_pos n
  rw [Nat.le_div_iff_mul_le hpos]
  rw [Nat.mul_comm floor (n + 1)]
  exact dlmm_pro_sum_fee_ge_floor cliff floor decay (n + 1)

theorem dlmm_pro_avg_fee_le_cliff :
    ∀ (cliff floor decay n : Nat), floor ≤ cliff →
      dlmm_pro_avg_fee cliff floor decay (n + 1) ≤ cliff := by
  intro cliff floor decay n hfloor
  unfold dlmm_pro_avg_fee
  have hpos : 0 < n + 1 := Nat.succ_pos n
  rw [Nat.div_le_iff_le_mul hpos]
  have hsum := dlmm_pro_sum_fee_le_cliff cliff floor decay (n + 1) hfloor
  rw [Nat.mul_comm (n + 1) cliff] at hsum
  omega

theorem dlmm_pro_avg_fee_zero_is_cliff :
    ∀ (cliff floor decay : Nat), dlmm_pro_avg_fee cliff floor decay 0 = cliff := by
  intro cliff floor decay; rfl

theorem dlmm_pro_period_fee_beyond_floor_vector :
    dlmm_pro_period_fee 1000 100 150 10 = 100 := by decide

theorem dlmm_pro_avg_fee_beyond_floor_vector :
    dlmm_pro_avg_fee 1000 100 150 10 = 415 := by decide

private theorem dlmm_pro_sum_fee_ge_last :
    ∀ (cliff floor decay n : Nat),
      (n + 1) * dlmm_pro_period_fee cliff floor decay n ≤
        dlmm_pro_sum_fee cliff floor decay (n + 1) := by
  intro cliff floor decay n
  induction n with
  | zero => simp [dlmm_pro_sum_fee]
  | succ n ih =>
      unfold dlmm_pro_sum_fee
      have hstep := dlmm_pro_period_fee_step_le cliff floor decay n
      calc
        (n + 1 + 1) * dlmm_pro_period_fee cliff floor decay (n + 1)
            = (n + 1) * dlmm_pro_period_fee cliff floor decay (n + 1) +
                dlmm_pro_period_fee cliff floor decay (n + 1) :=
              Nat.succ_mul (n + 1) _
        _ ≤ (n + 1) * dlmm_pro_period_fee cliff floor decay n +
                dlmm_pro_period_fee cliff floor decay (n + 1) :=
              Nat.add_le_add_right (Nat.mul_le_mul_left (n + 1) hstep) _
        _ ≤ dlmm_pro_sum_fee cliff floor decay (n + 1) +
                dlmm_pro_period_fee cliff floor decay (n + 1) :=
              Nat.add_le_add_right ih _
        _ = dlmm_pro_period_fee cliff floor decay (n + 1) +
                dlmm_pro_sum_fee cliff floor decay (n + 1) := Nat.add_comm _ _

theorem dlmm_pro_avg_fee_step_le :
    ∀ (cliff floor decay n : Nat),
      dlmm_pro_avg_fee cliff floor decay (n + 2) ≤
        dlmm_pro_avg_fee cliff floor decay (n + 1) := by
  intro cliff floor decay n
  let k := n + 1
  let f := dlmm_pro_period_fee cliff floor decay (n + 1)
  let s := dlmm_pro_sum_fee cliff floor decay (n + 1)
  have hsum : dlmm_pro_sum_fee cliff floor decay (n + 2) = s + f := by
    simp only [s, f, dlmm_pro_sum_fee]
    exact Nat.add_comm _ _
  have hfk : f * k ≤ s := by
    have hstep := dlmm_pro_period_fee_step_le cliff floor decay n
    have hlast := dlmm_pro_sum_fee_ge_last cliff floor decay n
    have hmul : k * f ≤ k * dlmm_pro_period_fee cliff floor decay n :=
      Nat.mul_le_mul_left k hstep
    have hmul' : f * k = k * f := Nat.mul_comm f k
    rw [hmul']
    exact Nat.le_trans hmul hlast
  have hfavg : f ≤ s / k := (Nat.le_div_iff_mul_le (by omega : 0 < k)).mpr hfk
  have hleft : dlmm_pro_avg_fee cliff floor decay (n + 2) = (s + f) / (k + 1) := by
    change dlmm_pro_sum_fee cliff floor decay (n + 2) / (n + 2) = (s + f) / (k + 1)
    rw [hsum]
  have hright : dlmm_pro_avg_fee cliff floor decay (n + 1) = s / k := by
    simp [dlmm_pro_avg_fee, s, k]
  rw [hleft, hright]
  have hkpos : 0 < k + 1 := by omega
  rw [Nat.div_le_iff_le_mul hkpos]
  have hmod := Nat.div_add_mod s k
  have hmodlt := Nat.mod_lt s (by omega : 0 < k)
  have hcanc : (s / k) * (k + 1) + (k + 1) - 1 = (s / k) * (k + 1) + k := by omega
  rw [hcanc]
  rw [Nat.mul_add (s / k) k 1]
  rw [Nat.mul_comm (s / k) k]
  omega

/-! ## Version policy enter-only halt (#499) -/

/-- Action kernel soundness: blocking is exact — only action code 1 (ENTER)
while `blocksEnter` is true. Every non-ENTER action and every fail-open state
returns false. -/
theorem version_policy_blocks_action_iff :
    ∀ (action : Nat) (blocksEnter : Bool),
      versionPolicyBlocksAction action blocksEnter = true ↔
        action = 1 ∧ blocksEnter = true := by
  intro action blocksEnter
  unfold versionPolicyBlocksAction
  by_cases h : action = 1
  · simp [h]
  · simp [h]

/-- EXIT, settled, claimed, reconciled, rebalanced, held or closed actions are
NEVER blocked, whatever the policy state. -/
theorem version_policy_non_enter_never_blocked :
    ∀ (action : Nat) (blocksEnter : Bool),
      action ≠ 1 → versionPolicyBlocksAction action blocksEnter = false := by
  intro action blocksEnter hne
  unfold versionPolicyBlocksAction
  have hfalse : decide (action = 1) = false := by simp [hne]
  simp [hfalse]

theorem version_policy_exit_never_blocked :
    ∀ (blocksEnter : Bool), versionPolicyBlocksAction 2 blocksEnter = false := by
  intro b
  exact version_policy_non_enter_never_blocked 2 b (by decide)

theorem version_policy_rebalance_never_blocked :
    ∀ (blocksEnter : Bool), versionPolicyBlocksAction 3 blocksEnter = false := by
  intro b
  exact version_policy_non_enter_never_blocked 3 b (by decide)

theorem version_policy_hold_never_blocked :
    ∀ (blocksEnter : Bool), versionPolicyBlocksAction 4 blocksEnter = false := by
  intro b
  exact version_policy_non_enter_never_blocked 4 b (by decide)

theorem version_policy_settlement_never_blocked :
    ∀ (blocksEnter : Bool), versionPolicyBlocksAction 5 blocksEnter = false := by
  intro b
  exact version_policy_non_enter_never_blocked 5 b (by decide)

theorem version_policy_claim_never_blocked :
    ∀ (blocksEnter : Bool), versionPolicyBlocksAction 6 blocksEnter = false := by
  intro b
  exact version_policy_non_enter_never_blocked 6 b (by decide)

theorem version_policy_reconcile_never_blocked :
    ∀ (blocksEnter : Bool), versionPolicyBlocksAction 7 blocksEnter = false := by
  intro b
  exact version_policy_non_enter_never_blocked 7 b (by decide)

theorem version_policy_close_never_blocked :
    ∀ (blocksEnter : Bool), versionPolicyBlocksAction 8 blocksEnter = false := by
  intro b
  exact version_policy_non_enter_never_blocked 8 b (by decide)

/-- Disabled policy never blocks ENTER. -/
theorem version_policy_disabled_never_blocks_enter :
    ∀ (override valid fresh verified inGrace below : Bool),
      versionPolicyBlocksEnter false override valid fresh verified inGrace below = false := by
  intro o v f ve g b
  simp [versionPolicyBlocksEnter]

/-- Air-gapped operator override never blocks ENTER. -/
theorem version_policy_override_never_blocks_enter :
    ∀ (enabled valid fresh verified inGrace below : Bool),
      versionPolicyBlocksEnter enabled true valid fresh verified inGrace below = false := by
  intro e v f ve g b
  simp [versionPolicyBlocksEnter]

/-- Invalid schema/signature policy state never blocks ENTER. -/
theorem version_policy_invalid_never_blocks_enter :
    ∀ (enabled override fresh verified inGrace below : Bool),
      versionPolicyBlocksEnter enabled override false fresh verified inGrace below = false := by
  intro e o f ve g b
  simp [versionPolicyBlocksEnter]

/-- Stale cache never blocks ENTER. -/
theorem version_policy_stale_never_blocks_enter :
    ∀ (enabled override valid verified inGrace below : Bool),
      versionPolicyBlocksEnter enabled override valid false verified inGrace below = false := by
  intro e o v ve g b
  simp [versionPolicyBlocksEnter]

/-- Unverified policy state (no key / missing or bad signature) never blocks ENTER. -/
theorem version_policy_unverified_never_blocks_enter :
    ∀ (enabled override valid fresh inGrace below : Bool),
      versionPolicyBlocksEnter enabled override valid fresh false inGrace below = false := by
  intro e o v f g b
  simp [versionPolicyBlocksEnter]

/-- In-grace policy never blocks ENTER. -/
theorem version_policy_grace_never_blocks_enter :
    ∀ (enabled override valid fresh verified below : Bool),
      versionPolicyBlocksEnter enabled override valid fresh verified true below = false := by
  intro e o v f ve b
  simp [versionPolicyBlocksEnter]

/-- `version >= minSupported` never blocks ENTER. -/
theorem version_policy_supported_never_blocks_enter :
    ∀ (enabled override valid fresh verified inGrace : Bool),
      versionPolicyBlocksEnter enabled override valid fresh verified inGrace false = false := by
  intro e o v f ve g
  simp [versionPolicyBlocksEnter]

/-- Verified + valid + fresh + past-grace + version < minSupported (and not
disabled/overridden) blocks ENTER — and the action kernel blocks code 1. -/
theorem version_policy_verified_fresh_past_grace_below_blocks_enter :
    versionPolicyBlocksEnter true false true true true false true = true := by
  decide

theorem version_policy_enter_blocked_when_halted :
    versionPolicyBlocksAction 1
      (versionPolicyBlocksEnter true false true true true false true) = true := by
  decide

/-- A verified, valid, fresh, past-grace policy at/below minSupported does not
block ENTER (semver guard complement). -/
theorem version_policy_verified_past_grace_supported_no_halt :
    versionPolicyBlocksAction 1
      (versionPolicyBlocksEnter true false true true true false false) = false := by
  decide

/-! ## Jupiter Swap V2 route selection + fail-closed verifier gates -/

theorem jupiter_v2_route_off_never_v2 :
    ∀ (available verified improves : Bool),
      jupiter_v2_route_action 0 available verified improves = 0 := by
  intro a v i
  rfl

theorem jupiter_v2_route_unknown_mode_fail_closed_four :
    ∀ (available verified improves : Bool),
      jupiter_v2_route_action 4 available verified improves = 0 := by
  intro a v i
  rfl

theorem jupiter_v2_route_unknown_mode_fail_closed_99 :
    ∀ (available verified improves : Bool),
      jupiter_v2_route_action 99 available verified improves = 0 := by
  intro a v i
  rfl

/-- Shadow mode is observational only: it never selects the executable V2
route, whatever the quote/verification/improvement inputs are. -/
theorem jupiter_v2_route_shadow_never_live :
    ∀ (available verified improves : Bool),
      jupiter_v2_route_action 1 available verified improves ≠ 3 := by
  intro a v i
  cases a <;> cases v <;> cases i <;> decide

theorem jupiter_v2_route_shadow_verified_improves_is_shadow :
    jupiter_v2_route_action 1 true true true = 2 := by decide

theorem jupiter_v2_route_shadow_unverified_falls_back :
    ∀ (improves : Bool), jupiter_v2_route_action 1 true false improves = 1 := by
  intro i; cases i <;> decide

theorem jupiter_v2_route_shadow_non_improving_falls_back :
    jupiter_v2_route_action 1 true true false = 1 := by decide

/-- Canary/live only execute V2 after verification and a net improvement. -/
theorem jupiter_v2_route_canary_verified_improves_is_live :
    jupiter_v2_route_action 2 true true true = 3 := by decide

theorem jupiter_v2_route_live_verified_improves_is_live :
    jupiter_v2_route_action 3 true true true = 3 := by decide

theorem jupiter_v2_route_canary_unverified_falls_back :
    ∀ (improves : Bool), jupiter_v2_route_action 2 true false improves = 1 := by
  intro i; cases i <;> decide

theorem jupiter_v2_route_live_non_improving_falls_back :
    jupiter_v2_route_action 3 true true false = 1 := by decide

theorem jupiter_v2_route_live_quote_unavailable_is_v1 :
    ∀ (verified improves : Bool),
      jupiter_v2_route_action 3 false verified improves = 0 := by
  intro v i
  rfl

theorem jupiter_v2_sim_required_incomplete_rejects :
    jupiter_v2_sim_gate true false = false := by decide

theorem jupiter_v2_sim_complete_passes :
    ∀ (required : Bool), jupiter_v2_sim_gate required true = true := by
  intro r; cases r <;> decide

theorem jupiter_v2_sim_not_required_passes :
    ∀ (complete : Bool), jupiter_v2_sim_gate false complete = true := by
  intro c; cases c <;> decide

theorem jupiter_v2_rfq_jupiterz_without_original_rejects :
    jupiter_v2_rfq_gate true false = false := by decide

theorem jupiter_v2_rfq_jupiterz_with_original_passes :
    jupiter_v2_rfq_gate true true = true := by decide

theorem jupiter_v2_rfq_non_rfq_passes :
    ∀ (has_original : Bool), jupiter_v2_rfq_gate false has_original = true := by
  intro h; cases h <;> decide

/-! ## Jupiter Swap V2 net output + fail-closed route/verifier gates -/

/-- Platform-fee rate is monotone in the bps input on the clamped range. -/
private theorem jupiter_v2_fee_from_rate_mono (gross : Nat) {f1 f2 : Nat} (h : f1 ≤ f2) :
    jupiter_v2_fee_from_rate gross f1 ≤ jupiter_v2_fee_from_rate gross f2 := by
  unfold jupiter_v2_fee_from_rate
  have hmin : min f1 10000 ≤ min f2 10000 := min_const_right_mono f1 f2 10000 h
  have h1 : (min f1 10000) * 100 ≤ (min f2 10000) * 100 :=
    Nat.mul_le_mul_right 100 hmin
  have h2 : gross * ((min f1 10000) * 100) ≤ gross * ((min f2 10000) * 100) :=
    Nat.mul_le_mul_left gross h1
  exact Nat.div_le_div_right h2

/-- Platform fee is monotone in the bps input (gross-clamped). -/
private theorem jupiter_v2_platform_fee_mono (gross extra_fee : Nat) {f1 f2 : Nat}
    (h : f1 ≤ f2) :
    jupiter_v2_platform_fee gross f1 extra_fee ≤
      jupiter_v2_platform_fee gross f2 extra_fee := by
  unfold jupiter_v2_platform_fee
  exact min_right_mono gross _ _
    (Nat.add_le_add (jupiter_v2_fee_from_rate_mono gross h) (Nat.le_refl extra_fee))

/-- Output after fees is antitone in the fee bps input. -/
private theorem jupiter_v2_after_fees_antitone (gross extra_fee : Nat) {f1 f2 : Nat}
    (h : f1 ≤ f2) :
    jupiter_v2_after_fees gross f2 extra_fee ≤
      jupiter_v2_after_fees gross f1 extra_fee := by
  unfold jupiter_v2_after_fees
  have hfee := jupiter_v2_platform_fee_mono gross extra_fee h
  omega

/-- Landing-adjusted output is antitone in the fee bps input. -/
private theorem jupiter_v2_landing_adjusted_antitone_fee
    (gross extra_fee landing : Nat) {f1 f2 : Nat} (h : f1 ≤ f2) :
    jupiter_v2_landing_adjusted gross f2 extra_fee landing ≤
      jupiter_v2_landing_adjusted gross f1 extra_fee landing := by
  unfold jupiter_v2_landing_adjusted
  have h1 := jupiter_v2_after_fees_antitone gross extra_fee h
  exact Nat.div_le_div_right (Nat.mul_le_mul_right (min landing 1_000_000) h1)

/-- Net expected output is antitone in the fee bps input: increasing the V2
swap/platform fee can never increase net V2 output, so it can never flip a
non-winning V2 route into a winner. -/
theorem jupiter_v2_net_out_fee_antitone :
    ∀ (gross extra_fee priority_out landing f1 f2 : Nat), f1 ≤ f2 →
      jupiter_v2_net_out gross f2 extra_fee priority_out landing ≤
        jupiter_v2_net_out gross f1 extra_fee priority_out landing := by
  intro gross extra_fee priority_out landing f1 f2 h
  unfold jupiter_v2_net_out
  have hla := jupiter_v2_landing_adjusted_antitone_fee gross extra_fee landing h
  omega

/-- Net expected output is antitone in the priority fee: increasing the V2
priority fee can never increase net V2 output (zero-clamped below). -/
theorem jupiter_v2_net_out_priority_fee_antitone :
    ∀ (gross fee_bps extra_fee landing p1 p2 : Nat), p1 ≤ p2 →
      jupiter_v2_net_out gross fee_bps extra_fee p2 landing ≤
        jupiter_v2_net_out gross fee_bps extra_fee p1 landing := by
  intro gross fee_bps extra_fee landing p1 p2 h
  unfold jupiter_v2_net_out
  omega

theorem jupiter_v2_net_out_zero_fees_keeps_gross :
    jupiter_v2_net_out 1000 0 0 0 1_000_000 = 1000 := by decide

theorem jupiter_v2_net_out_platform_fee_concrete :
    jupiter_v2_net_out 10000 100 0 0 1_000_000 = 9900 := by decide

theorem jupiter_v2_net_out_priority_clamps_to_zero :
    jupiter_v2_net_out 1000 0 0 2000 1_000_000 = 0 := by decide

/-- A V2 net output equal to V1 can never be preferred (tie is fallback). -/
theorem jupiter_v2_tie_never_preferred :
    ∀ (net min_bps : Nat), jupiter_v2_prefers_v2 net net min_bps = false := by
  intro net min_bps
  have hlt : ¬ net < net := by omega
  unfold jupiter_v2_prefers_v2
  simp [hlt]

/-- A V2 net output ≤ V1 net output can never be preferred. -/
theorem jupiter_v2_net_le_v1_never_preferred :
    ∀ (v2 v1 min_bps : Nat), v2 ≤ v1 → jupiter_v2_prefers_v2 v2 v1 min_bps = false := by
  intro v2 v1 min_bps h
  have hnot : ¬ v1 < v2 := by omega
  unfold jupiter_v2_prefers_v2
  simp [hnot]

/-- When the improvement is below the configured minimum margin, V2 is never
preferred (healthy V1 stays). -/
theorem jupiter_v2_below_min_margin_never_preferred :
    ∀ (v2 v1 min_bps : Nat), 0 < min_bps →
      (v2 - v1) * 10000 < min_bps * v1 →
      jupiter_v2_prefers_v2 v2 v1 min_bps = false := by
  intro v2 v1 min_bps hpos hbelow
  have hnz : min_bps ≠ 0 := by omega
  have hnotle : ¬ (min_bps * v1 ≤ (v2 - v1) * 10000) := by omega
  have hzero : decide (min_bps = 0) = false := decide_eq_false_iff_not.mpr hnz
  have hle : decide (min_bps * v1 ≤ (v2 - v1) * 10000) = false :=
    decide_eq_false_iff_not.mpr hnotle
  unfold jupiter_v2_prefers_v2
  simp [hzero, hle]

theorem jupiter_v2_prefers_v2_strict_improvement :
    jupiter_v2_prefers_v2 6666 6600 0 = true := by decide

theorem jupiter_v2_prefers_v2_meets_min_margin_exact :
    jupiter_v2_prefers_v2 6666 6600 100 = true := by decide

theorem jupiter_v2_prefers_v2_below_min_margin :
    jupiter_v2_prefers_v2 6665 6600 100 = false := by decide

theorem jupiter_v2_prefers_v2_tie_concrete :
    jupiter_v2_prefers_v2 6600 6600 0 = false := by decide

/-- Quote gate requires every trust/freshness/improvement condition. -/
theorem jupiter_v2_quote_gate_verification_false :
    ∀ (fee expiry improves : Bool), jupiter_v2_quote_gate false fee expiry improves = false := by decide

theorem jupiter_v2_quote_gate_fee_unknown_false :
    ∀ (verified expiry improves : Bool),
      jupiter_v2_quote_gate verified false expiry improves = false := by decide

theorem jupiter_v2_quote_gate_expired_false :
    ∀ (verified fee improves : Bool),
      jupiter_v2_quote_gate verified fee false improves = false := by decide

theorem jupiter_v2_quote_gate_all_true :
    jupiter_v2_quote_gate true true true true = true := by decide

/-- Off mode never selects the executable V2 route (returns v1). -/
theorem jupiter_v2_route_select_off_never_v2 :
    ∀ (available verified fee expiry improves : Bool),
      jupiter_v2_route_select 0 available verified fee expiry improves = 0 := by
  intro a v f e i
  simp [jupiter_v2_route_select]

/-- Unknown modes fail closed to v1 (never select V2). -/
theorem jupiter_v2_route_select_mode4_falls_back_v1 :
    ∀ (available verified fee expiry improves : Bool),
      jupiter_v2_route_select 4 available verified fee expiry improves = 0 := by
  intro a v f e i
  simp [jupiter_v2_route_select]

theorem jupiter_v2_route_select_mode99_falls_back_v1 :
    ∀ (available verified fee expiry improves : Bool),
      jupiter_v2_route_select 99 available verified fee expiry improves = 0 := by
  intro a v f e i
  simp [jupiter_v2_route_select]

/-- Shadow mode is observational only: it never authorizes live V2 execution. -/
theorem jupiter_v2_route_select_shadow_never_live :
    ∀ (available verified fee expiry improves : Bool),
      jupiter_v2_route_select 1 available verified fee expiry improves ≠ 3 := by
  intro a v f e i
  cases a <;> cases v <;> cases f <;> cases e <;> cases i <;> decide

theorem jupiter_v2_route_select_shadow_verified_improves_is_shadow :
    jupiter_v2_route_select 1 true true true true true = 2 := by decide

/-- Canary/live execute only when every gate passes. -/
theorem jupiter_v2_route_select_canary_all_gates_is_live :
    jupiter_v2_route_select 2 true true true true true = 3 := by decide

theorem jupiter_v2_route_select_live_all_gates_is_live :
    jupiter_v2_route_select 3 true true true true true = 3 := by decide

/-- Any failed local verification check falls back to v1 (never V2). -/
theorem jupiter_v2_route_select_verification_failure_falls_back :
    ∀ (mode : Nat) (available fee expiry improves : Bool),
      (mode = 1 ∨ mode = 2 ∨ mode = 3) → available = true →
      jupiter_v2_route_select mode available false fee expiry improves = 1 := by
  intro mode available fee expiry improves hm ha
  rcases hm with rfl | rfl | rfl <;>
    simp [jupiter_v2_route_select, jupiter_v2_quote_gate, ha]

/-- Unknown fee always fails closed to fallback-v1 (never selects V2). -/
theorem jupiter_v2_route_select_fee_unknown_falls_back :
    ∀ (mode : Nat) (available verified expiry improves : Bool),
      (mode = 1 ∨ mode = 2 ∨ mode = 3) → available = true →
      jupiter_v2_route_select mode available verified false expiry improves = 1 := by
  intro mode available verified expiry improves hm ha
  rcases hm with rfl | rfl | rfl <;>
    simp [jupiter_v2_route_select, jupiter_v2_quote_gate, ha]

/-- Expired/invalid quote always fails closed to fallback-v1. -/
theorem jupiter_v2_route_select_expired_quote_falls_back :
    ∀ (mode : Nat) (available verified fee improves : Bool),
      (mode = 1 ∨ mode = 2 ∨ mode = 3) → available = true →
      jupiter_v2_route_select mode available verified fee false improves = 1 := by
  intro mode available verified fee improves hm ha
  rcases hm with rfl | rfl | rfl <;>
    simp [jupiter_v2_route_select, jupiter_v2_quote_gate, ha]

/-- A failed gate (verification, unknown fee, or expired quote) never yields
the executable V2 route, for any mode or availability state. -/
theorem jupiter_v2_route_select_failed_gate_never_live :
    ∀ (mode : Nat) (available verified fee expiry improves : Bool),
      (verified = false ∨ fee = false ∨ expiry = false) →
      jupiter_v2_route_select mode available verified fee expiry improves ≠ 3 := by
  intro mode available verified fee expiry improves h
  have hg : jupiter_v2_quote_gate verified fee expiry improves = false := by
    rcases h with hv | hf | he
    · rw [hv]; simp [jupiter_v2_quote_gate]
    · rw [hf]; simp [jupiter_v2_quote_gate]
    · rw [he]; simp [jupiter_v2_quote_gate]
  by_cases h0 : mode = 0
  · subst h0; simp [jupiter_v2_route_select]
  by_cases h1 : mode = 1
  · subst h1; cases available <;> simp [jupiter_v2_route_select, hg]
  by_cases h2 : mode = 2
  · subst h2; cases available <;> simp [jupiter_v2_route_select, hg]
  by_cases h3 : mode = 3
  · subst h3; cases available <;> simp [jupiter_v2_route_select, hg]
  · simp [jupiter_v2_route_select, h0, h1, h2, h3]

/-- V1 message carrying ANY ComputeBudget instruction always fails the V1
fee-cap check (M1 bypass protection: the instruction cannot slip a dynamic
priority fee past the validated transactionConfig cap). -/
theorem jupiter_v2_v1_compute_budget_instruction_always_rejects :
    ∀ (config_fee_ok : Bool),
      jupiter_v2_v1_fee_cap_ok config_fee_ok true = false := by
  intro config_fee_ok
  simp [jupiter_v2_v1_fee_cap_ok]

/-- V1 fee-cap check also fails closed when the config fee cap itself fails. -/
theorem jupiter_v2_v1_config_fee_cap_failure_rejects :
    ∀ (has_compute_budget_instruction : Bool),
      jupiter_v2_v1_fee_cap_ok false has_compute_budget_instruction = false := by
  intro has_cb
  simp [jupiter_v2_v1_fee_cap_ok]

theorem jupiter_v2_v1_clean_config_passes :
    jupiter_v2_v1_fee_cap_ok true false = true := by decide

/-- Version-aware fee cap: v1 enforces the config cap AND rejects any
ComputeBudget instruction in the message. -/
theorem jupiter_v2_fee_cap_v1_compute_budget_always_rejects :
    ∀ (config_fee_ok legacy_ok : Bool) (limit price max_fee : Nat),
      jupiter_v2_fee_cap_ok true config_fee_ok true legacy_ok limit price max_fee = false := by
  intro config_fee_ok legacy_ok limit price max_fee
  simp [jupiter_v2_fee_cap_ok, jupiter_v2_v1_fee_cap_ok]

/-- Legacy/v0 fee cap: instruction-level validity is required. -/
theorem jupiter_v2_legacy_fee_cap_invalid_instructions_reject :
    ∀ (limit price max_fee : Nat),
      jupiter_v2_legacy_fee_cap_ok false limit price max_fee = false := by
  intro limit price max_fee
  simp [jupiter_v2_legacy_fee_cap_ok]

/-- Legacy/v0 fee cap: at the exact ceil boundary the cap passes. -/
theorem jupiter_v2_legacy_fee_cap_exact_boundary_passes :
    jupiter_v2_legacy_fee_cap_ok true 200000 1000 200 = true := by decide

/-- Legacy/v0 fee cap: one lamport below the total priority fee rejects. -/
theorem jupiter_v2_legacy_fee_cap_one_below_rejects :
    jupiter_v2_legacy_fee_cap_ok true 200000 1000 199 = false := by decide

/-- Unified fee-cap gate rejects a v1 message with a ComputeBudget
instruction regardless of the other flags. -/
theorem jupiter_v2_fee_cap_ok_v1_compute_budget_rejects_any_legacy :
    ∀ (config_fee_ok legacy_ok : Bool) (limit price max_fee : Nat),
      jupiter_v2_fee_cap_ok true config_fee_ok true legacy_ok limit price max_fee =
        jupiter_v2_v1_fee_cap_ok config_fee_ok true := by
  intro config_fee_ok legacy_ok limit price max_fee
  rfl

/-- Non-RFQ messages ignore digest equality in the submission gate. -/
theorem jupiter_v2_rfq_submit_live_signed_verified_passes :
    ∀ (o c : Nat),
      jupiter_v2_rfq_submit_ok 3 false true true o c = true := by
  intro o c
  simp [jupiter_v2_rfq_submit_ok]

/-- RFQ (immutability required) submits only byte-identical message digests. -/
theorem jupiter_v2_rfq_submit_requires_immutable_bytes :
    ∀ (mode : Nat) (signed verified : Bool) (o c : Nat), o ≠ c →
      jupiter_v2_rfq_submit_ok mode true signed verified o c = false := by
  intro mode signed verified o c hne
  have hbytes : jupiter_v2_rfq_bytes_immutable o c = false := by
    unfold jupiter_v2_rfq_bytes_immutable
    simp [hne]
  simp [jupiter_v2_rfq_submit_ok, hbytes]

/-- Mutated RFQ bytes fail verification even in live mode with a signed,
verified transaction. -/
theorem jupiter_v2_rfq_mutated_bytes_never_submit :
    ∀ (signed verified : Bool) (o c : Nat), o ≠ c →
      jupiter_v2_rfq_submit_ok 3 true signed verified o c = false := by
  intro signed verified o c hne
  have h := jupiter_v2_rfq_submit_requires_immutable_bytes 3 signed verified o c hne
  exact h

/-- RFQ bytes equality passes the immutability check. -/
theorem jupiter_v2_rfq_identical_bytes_immutable :
    ∀ (digest : Nat), jupiter_v2_rfq_bytes_immutable digest digest = true := by
  intro digest
  simp [jupiter_v2_rfq_bytes_immutable]

/-- Any non-live mode (off/shadow/canary/unknown) never submits, regardless of
signatures, verification, or byte immutability. -/
theorem jupiter_v2_rfq_submit_non_live_never_submits :
    ∀ (mode : Nat) (requires_immutability signed verified : Bool) (o c : Nat),
      mode ≠ 3 → jupiter_v2_rfq_submit_ok mode requires_immutability signed verified o c = false := by
  intro mode req signed verified o c hm
  have hdec : decide (mode = 3) = false := decide_eq_false_iff_not.mpr hm
  simp [jupiter_v2_rfq_submit_ok, hdec]

/-- Off mode never submits. -/
theorem jupiter_v2_rfq_submit_off_never_submits :
    ∀ (requires_immutability signed verified : Bool) (o c : Nat),
      jupiter_v2_rfq_submit_ok 0 requires_immutability signed verified o c = false := by
  intro req signed verified o c
  simp [jupiter_v2_rfq_submit_ok]

/-- Shadow mode never submits. -/
theorem jupiter_v2_rfq_submit_shadow_never_submits :
    ∀ (requires_immutability signed verified : Bool) (o c : Nat),
      jupiter_v2_rfq_submit_ok 1 requires_immutability signed verified o c = false := by
  intro req signed verified o c
  simp [jupiter_v2_rfq_submit_ok]

/-- Canary mode never submits through this strict gate. -/
theorem jupiter_v2_rfq_submit_canary_never_submits :
    ∀ (requires_immutability signed verified : Bool) (o c : Nat),
      jupiter_v2_rfq_submit_ok 2 requires_immutability signed verified o c = false := by
  intro req signed verified o c
  simp [jupiter_v2_rfq_submit_ok]

/-- Unsigned transactions never submit, even live/verified/immutable. -/
theorem jupiter_v2_rfq_submit_unsigned_never_submits :
    ∀ (mode : Nat) (requires_immutability verified : Bool) (o c : Nat),
      jupiter_v2_rfq_submit_ok mode requires_immutability false verified o c = false := by
  intro mode req verified o c
  simp [jupiter_v2_rfq_submit_ok]

/-- Unverified transactions never submit, even live/signed/immutable. -/
theorem jupiter_v2_rfq_submit_unverified_never_submits :
    ∀ (mode : Nat) (requires_immutability signed : Bool) (o c : Nat),
      jupiter_v2_rfq_submit_ok mode requires_immutability signed false o c = false := by
  intro mode req signed o c
  simp [jupiter_v2_rfq_submit_ok]

/-- Live + signed + verified + immutable RFQ bytes may submit. -/
theorem jupiter_v2_rfq_submit_live_valid_rfq_passes :
    ∀ (digest : Nat),
      jupiter_v2_rfq_submit_ok 3 true true true digest digest = true := by
  intro digest
  simp [jupiter_v2_rfq_submit_ok, jupiter_v2_rfq_bytes_immutable]

/-! ## Marketplace config packs and copy-signal v2 (#500, Wave 6B-3) -/

/-- A valid bounded weight can only scale the follower's local cap DOWN (never
above it); invalid signals and out-of-range weights stay within the cap (0). -/
theorem copy_signal_v2_effective_cap_le_local :
    ∀ (valid : Bool) (cap weight : Nat),
      copy_signal_v2_effective_cap valid cap weight ≤ cap := by
  intro valid cap weight
  unfold copy_signal_v2_effective_cap
  by_cases hcond : (valid && decide (0 < weight) && decide (weight ≤ 10000)) = true
  · rw [ite_eq_left hcond]
    have hle : weight ≤ 10000 := by
      simp only [Bool.and_eq_true, decide_eq_true_eq] at hcond
      exact hcond.2
    have hmul : cap * weight ≤ cap * 10000 := Nat.mul_le_mul_left cap hle
    have hdiv : cap * weight / 10000 ≤ cap * 10000 / 10000 := Nat.div_le_div_right hmul
    have hcancel : cap * 10000 / 10000 = cap := by
      rw [Nat.mul_comm cap 10000]
      exact Nat.mul_div_cancel_left cap (by decide : 0 < 10000)
    omega
  · rw [ite_eq_right hcond]
    omega

theorem copy_signal_v2_effective_cap_invalid_zero :
    ∀ (cap weight : Nat), copy_signal_v2_effective_cap false cap weight = 0 := by
  intro cap weight
  simp [copy_signal_v2_effective_cap]

theorem copy_signal_v2_effective_cap_zero_weight_zero :
    ∀ (valid : Bool) (cap : Nat), copy_signal_v2_effective_cap valid cap 0 = 0 := by
  intro valid cap
  cases valid <;> simp [copy_signal_v2_effective_cap]

theorem copy_signal_v2_effective_cap_weight_above_max_zero :
    ∀ (valid : Bool) (cap weight : Nat), 10000 < weight →
      copy_signal_v2_effective_cap valid cap weight = 0 := by
  intro valid cap weight hgt
  have hle : ¬ weight ≤ 10000 := by omega
  cases valid <;> simp [copy_signal_v2_effective_cap, hle]

theorem copy_signal_v2_effective_cap_at_max_weight_is_cap :
    ∀ (cap : Nat), copy_signal_v2_effective_cap true cap 10000 = cap := by
  intro cap
  simp [copy_signal_v2_effective_cap]

theorem copy_signal_v2_effective_cap_concrete_quarter :
    copy_signal_v2_effective_cap true 50000 2500 = 12500 := by decide

theorem copy_signal_v2_effective_cap_concrete_sub_unit :
    copy_signal_v2_effective_cap true 50000 100 = 500 := by decide

theorem copy_signal_v2_effective_cap_concrete_full :
    copy_signal_v2_effective_cap true 30000 10000 = 30000 := by decide

theorem copy_signal_v2_effective_cap_concrete_out_of_range :
    copy_signal_v2_effective_cap true 50000 15000 = 0 := by decide

/-- Follower local EXIT is sovereign for every creator action and validity. -/
theorem copy_signal_v2_local_exit_always_wins :
    ∀ (valid : Bool) (creator : Nat),
      copy_signal_v2_follower_action true valid creator = 4 := by
  intro valid creator
  rfl

theorem copy_signal_v2_invalid_without_local_exit_fails_open :
    ∀ (creator : Nat), copy_signal_v2_follower_action false false creator = 0 := by
  intro creator
  rfl

theorem copy_signal_v2_invalid_with_local_exit_stays_exit :
    ∀ (creator : Nat), copy_signal_v2_follower_action true false creator = 4 := by
  intro creator
  rfl

/-- A valid creator EXIT maps to follower EXIT (with or without local EXIT). -/
theorem copy_signal_v2_valid_exit_maps_to_exit :
    ∀ (localExit : Bool), copy_signal_v2_follower_action localExit true 4 = 4 := by
  intro localExit
  cases localExit <;> rfl

theorem copy_signal_v2_valid_hints_pass_through :
    copy_signal_v2_follower_action false true 1 = 1 ∧
      copy_signal_v2_follower_action false true 2 = 2 ∧
      copy_signal_v2_follower_action false true 3 = 3 := by decide

theorem copy_signal_v2_unknown_creator_action_fails_open :
    copy_signal_v2_follower_action false true 5 = 0 := by decide

/-- Pack install is rejected for a forbidden key, non-paper token mode, or
PAPER_TRADING=false, and the installed PAPER_TRADING flag is always true. -/
theorem config_pack_install_rejects_forbidden_key :
    ∀ (nonpaper paperFalse : Bool),
      config_pack_install_ok true nonpaper paperFalse = (false, true) := by
  intro nonpaper paperFalse
  cases nonpaper <;> cases paperFalse <;> rfl

theorem config_pack_install_rejects_nonpaper_token_mode :
    ∀ (forbidden paperFalse : Bool),
      config_pack_install_ok forbidden true paperFalse = (false, true) := by
  intro forbidden paperFalse
  cases forbidden <;> cases paperFalse <;> rfl

theorem config_pack_install_rejects_paper_trading_false :
    ∀ (forbidden nonpaper : Bool),
      config_pack_install_ok forbidden nonpaper true = (false, true) := by
  intro forbidden nonpaper
  cases forbidden <;> cases nonpaper <;> rfl

theorem config_pack_install_accepts_clean_pack :
    config_pack_install_ok false false false = (true, true) := by decide

theorem config_pack_install_paper_trading_always_true :
    ∀ (forbidden nonpaper paperFalse : Bool),
      (config_pack_install_ok forbidden nonpaper paperFalse).2 = true := by
  intro forbidden nonpaper paperFalse
  cases forbidden <;> cases nonpaper <;> cases paperFalse <;> rfl

theorem config_pack_install_ok_iff_safe :
    ∀ (forbidden nonpaper paperFalse : Bool),
      (config_pack_install_ok forbidden nonpaper paperFalse).1 =
        !(forbidden || (nonpaper || paperFalse)) := by
  intro forbidden nonpaper paperFalse
  cases forbidden <;> cases nonpaper <;> cases paperFalse <;> rfl

/-! ## Blizz wallet-quality overlay (#500): do_not_copy-only disqualification -/

/-- Disqualification holds iff the verdict code is exactly 4 (`do_not_copy`). -/
theorem blizz_disqualifies_iff_code_four :
    ∀ (code : Nat), blizz_verdict_disqualifies code = decide (code = 4) := by
  intro code
  rfl

/-- Unknown and non-disqualifying codes never disqualify (fail-open). -/
theorem blizz_unknown_codes_never_disqualify :
    ∀ (code : Nat), code ≠ 4 → blizz_verdict_disqualifies code = false := by
  intro code hne
  simp [blizz_verdict_disqualifies, hne]

/-- Concrete pins: only `do_not_copy` (4) disqualifies; `copy_small` (1),
`watch` (3), `no_data` (5), and unknown (0) never do. -/
theorem blizz_verdict_disqualifies_concrete :
    blizz_verdict_disqualifies 4 = true ∧
      blizz_verdict_disqualifies 0 = false ∧
      blizz_verdict_disqualifies 1 = false ∧
      blizz_verdict_disqualifies 2 = false ∧
      blizz_verdict_disqualifies 3 = false ∧
      blizz_verdict_disqualifies 5 = false ∧
      blizz_verdict_disqualifies 99 = false := by decide

/-- A non-allowlisted wallet is never boost-included, whatever its verdict. -/
theorem blizz_boost_included_requires_allowlist :
    ∀ (code : Nat), blizz_boost_included false code = false := by
  intro code
  simp [blizz_boost_included]

/-- An allowlisted wallet with a known `do_not_copy` verdict loses the boost. -/
theorem blizz_boost_included_disqualified_excluded :
    blizz_boost_included true 4 = false := by decide

/-- An allowlisted wallet with any non-disqualifying verdict keeps the boost. -/
theorem blizz_boost_included_unknown_included :
    ∀ (code : Nat), code ≠ 4 → blizz_boost_included true code = true := by
  intro code hne
  simp [blizz_boost_included, blizz_verdict_disqualifies, hne]

/-- Concrete boost-inclusion pins across verdict codes. -/
theorem blizz_boost_included_concrete :
    blizz_boost_included true 1 = true ∧
      blizz_boost_included true 2 = true ∧
      blizz_boost_included true 3 = true ∧
      blizz_boost_included true 5 = true ∧
      blizz_boost_included true 0 = true ∧
      blizz_boost_included false 1 = false ∧
      blizz_boost_included false 4 = false := by decide

/-! ## Runner dip-entry lifecycle + realized observation-window floors -/

theorem provably_unfilled_single_sided_y_requires_above_range :
    ∀ (ex ey fees rewards : Nat) (active upper : Int) (paper neverRange : Bool)
      (lx ly : Nat),
      active ≤ upper →
      provably_unfilled_single_sided_y ex ey fees rewards active upper paper neverRange
        lx ly = false := by
  intro ex ey fees rewards active upper paper neverRange lx ly hle
  have hnot : ¬ (upper < active) := by omega
  simp [provably_unfilled_single_sided_y, hnot]

theorem provably_unfilled_single_sided_y_zero_fees_required :
    ∀ (ex ey rewards fees : Nat) (active upper : Int) (paper neverRange : Bool)
      (lx ly : Nat),
      0 < fees →
      provably_unfilled_single_sided_y ex ey fees rewards active upper paper neverRange
        lx ly = false := by
  intro ex ey rewards fees active upper paper neverRange lx ly hfees
  have hne : fees ≠ 0 := Nat.ne_of_gt hfees
  simp [provably_unfilled_single_sided_y, hne]

theorem provably_unfilled_single_sided_y_zero_rewards_required :
    ∀ (ex ey fees rewards : Nat) (active upper : Int) (paper neverRange : Bool)
      (lx ly : Nat),
      0 < rewards →
      provably_unfilled_single_sided_y ex ey fees rewards active upper paper neverRange
        lx ly = false := by
  intro ex ey fees rewards active upper paper neverRange lx ly hrw
  have hne : rewards ≠ 0 := Nat.ne_of_gt hrw
  simp [provably_unfilled_single_sided_y, hne]

theorem provably_unfilled_single_sided_y_live_x_zero_required :
    ∀ (ex ey fees rewards : Nat) (active upper : Int) (neverRange : Bool)
      (lx ly : Nat),
      0 < lx →
      provably_unfilled_single_sided_y ex ey fees rewards active upper false neverRange
        lx ly = false := by
  intro ex ey fees rewards active upper neverRange lx ly hx
  have hne : lx ≠ 0 := Nat.ne_of_gt hx
  simp [provably_unfilled_single_sided_y, hne]

theorem provably_unfilled_single_sided_y_paper_witness :
    provably_unfilled_single_sided_y 0 1000 0 0 5000 4882 true true 0 0 = true := by
  decide

theorem provably_unfilled_single_sided_y_live_y_only_witness :
    provably_unfilled_single_sided_y 0 1000 0 0 (-198) (-206) false false 0 100 = true := by
  decide

theorem provably_unfilled_single_sided_y_in_range_witness :
    provably_unfilled_single_sided_y 0 1000 0 0 4882 4882 true true 0 0 = false := by
  decide

theorem plan_chase_up_band_nonnegative_dip_none :
    ∀ (active half dip : Int),
      0 ≤ dip → plan_chase_up_band active dip half = none := by
  intro active half dip hge
  have hnot : ¬ (dip < 0) := by omega
  simp [plan_chase_up_band, hnot]

theorem plan_chase_up_band_nonpositive_half_width_none :
    ∀ (active dip half : Int),
      half ≤ 0 → plan_chase_up_band active dip half = none := by
  intro active dip half hle
  have hnot : ¬ (1 ≤ half) := by omega
  simp [plan_chase_up_band, hnot]

theorem plan_chase_up_band_witness :
    plan_chase_up_band 5000 (-13) 5 = some (4982, 4992) := by
  decide

theorem plan_chase_up_band_reaches_active_none :
    plan_chase_up_band 5000 (-5) 5 = none := by
  decide

theorem plan_chase_up_band_planned_below_active :
    ∀ (active dip half lower upper : Int),
      plan_chase_up_band active dip half = some (lower, upper) →
        upper < active ∧ lower ≤ upper := by
  intro active dip half lower upper h
  unfold plan_chase_up_band at h
  by_cases hguard : (decide (dip < 0) && decide (1 ≤ half)) = true
  · rw [ite_eq_left hguard] at h
    dsimp only at h
    by_cases hinner :
        (decide (active + dip + half < active) &&
          decide (active + dip - half < active + dip + half)) = true
    · rw [ite_eq_left hinner] at h
      injection h with hpair
      simp only [Bool.and_eq_true, decide_eq_true_eq] at hinner
      have hlo : lower = active + dip - half :=
        (congrArg Prod.fst hpair).symm
      have hup : upper = active + dip + half :=
        (congrArg Prod.snd hpair).symm
      omega
    · rw [ite_eq_right hinner] at h
      cases h
  · rw [ite_eq_right hguard] at h
    cases h

theorem runner_relist_unfilled_holds :
    ∀ (actionable : Bool) (active lower upper : Int),
      runner_relist_action false actionable active lower upper = 0 := by
  intro actionable active lower upper
  unfold runner_relist_action
  simp

theorem runner_relist_unfilled_never_relists :
    ∀ (actionable : Bool) (active lower upper : Int),
      runner_relist_action false actionable active lower upper ≠ 2 := by
  intro actionable active lower upper
  rw [runner_relist_unfilled_holds]
  decide

theorem runner_relist_below_range_never_relists :
    ∀ (filled actionable : Bool) (active lower upper : Int),
      active < lower →
      runner_relist_action filled actionable active lower upper ≠ 2 := by
  intro filled actionable active lower upper hlt
  unfold runner_relist_action
  cases filled <;> simp [hlt]

theorem runner_relist_in_range_holds :
    ∀ (filled actionable : Bool) (active lower upper : Int),
      lower ≤ active → active ≤ upper →
      runner_relist_action filled actionable active lower upper = 0 := by
  intro filled actionable active lower upper hlo hhi
  have hlt : ¬ (active < lower) := by omega
  have hgt : ¬ (upper < active) := by omega
  unfold runner_relist_action
  cases filled <;> simp [hlt, hgt]

theorem runner_relist_above_range_filled_actionable_relists :
    ∀ (active lower upper : Int),
      lower ≤ upper → upper < active →
      runner_relist_action true true active lower upper = 2 := by
  intro active lower upper hlu hact
  have hlt : ¬ (active < lower) := by omega
  unfold runner_relist_action
  simp [hlt, hact]

theorem runner_relist_above_range_not_actionable_holds :
    ∀ (active lower upper : Int),
      lower ≤ upper → upper < active →
      runner_relist_action true false active lower upper = 0 := by
  intro active lower upper hlu hact
  have hlt : ¬ (active < lower) := by omega
  unfold runner_relist_action
  simp [hlt, hact]

theorem realized_tir_min_tracked_ms_default_floor :
    ∀ (scan defaultFloor override : Nat),
      realized_tir_min_tracked_ms scan defaultFloor false override =
        max (5 * scan) defaultFloor := by
  intro scan defaultFloor override
  simp [realized_tir_min_tracked_ms]

theorem realized_tir_min_tracked_ms_default_15m_witness :
    realized_tir_min_tracked_ms 60000 900000 false 43200000 = 900000 := by
  decide

theorem realized_tir_min_tracked_ms_long_scan_5x_floors :
    realized_tir_min_tracked_ms 600000 900000 false 0 = 3000000 := by
  decide

theorem realized_tir_min_tracked_ms_zero_override_clamps_zero :
    ∀ (scan defaultFloor : Nat),
      realized_tir_min_tracked_ms scan defaultFloor true 0 = 0 := by
  intro scan defaultFloor
  unfold realized_tir_min_tracked_ms
  simp

theorem realized_tir_min_tracked_ms_high_override_never_inflates :
    ∀ (scan defaultFloor override : Nat),
      max (5 * scan) defaultFloor ≤ override →
      realized_tir_min_tracked_ms scan defaultFloor true override =
        max (5 * scan) defaultFloor := by
  intro scan defaultFloor override hge
  unfold realized_tir_min_tracked_ms
  rw [ite_eq_left rfl, Nat.min_eq_left hge]

theorem realized_tir_min_tracked_ms_12h_override_does_not_inflate :
    realized_tir_min_tracked_ms 60000 900000 true 43200000 = 900000 := by
  decide

theorem realized_tir_min_tracked_ms_small_override_shortens :
    realized_tir_min_tracked_ms 60000 900000 true 60000 = 60000 := by
  decide

theorem realized_tir_min_tracked_ms_never_exceeds_base :
    ∀ (scan defaultFloor override : Nat) (hasOverride : Bool),
      realized_tir_min_tracked_ms scan defaultFloor hasOverride override ≤
        max (5 * scan) defaultFloor := by
  intro scan defaultFloor override hasOverride
  unfold realized_tir_min_tracked_ms
  split
  · exact Nat.min_le_left _ _
  · exact Nat.le_refl _

theorem net_bleed_min_age_ms_default_floor :
    ∀ (defaultFloor override : Nat),
      net_bleed_min_age_ms defaultFloor false override = defaultFloor := by
  intro defaultFloor override
  simp [net_bleed_min_age_ms]

theorem net_bleed_min_age_ms_zero_override_clamps_zero :
    ∀ (defaultFloor : Nat),
      net_bleed_min_age_ms defaultFloor true 0 = 0 := by
  intro defaultFloor
  unfold net_bleed_min_age_ms
  simp

theorem net_bleed_min_age_ms_high_override_never_inflates :
    ∀ (defaultFloor override : Nat),
      defaultFloor ≤ override →
      net_bleed_min_age_ms defaultFloor true override = defaultFloor := by
  intro defaultFloor override hge
  unfold net_bleed_min_age_ms
  rw [ite_eq_left rfl, Nat.min_eq_left hge]

theorem net_bleed_min_age_ms_12h_override_witness :
    net_bleed_min_age_ms 900000 true 43200000 = 900000 := by
  decide

theorem net_bleed_min_age_ms_zero_override_witness :
    net_bleed_min_age_ms 900000 true 0 = 0 := by
  decide

theorem net_bleed_min_age_ms_never_exceeds_floor :
    ∀ (defaultFloor override : Nat) (hasOverride : Bool),
      net_bleed_min_age_ms defaultFloor hasOverride override ≤ defaultFloor := by
  intro defaultFloor override hasOverride
  unfold net_bleed_min_age_ms
  split
  · exact Nat.min_le_left _ _
  · exact Nat.le_refl _

theorem systemone_cohort_floor_minimum_ten :
    ∀ (minSamples : Nat), 10 ≤ systemone_cohort_floor minSamples := by
  intro minSamples
  unfold systemone_cohort_floor
  exact Nat.le_max_left _ _

theorem systemone_cohort_floor_thirty_is_fifteen :
    systemone_cohort_floor 30 = 15 := by decide

theorem systemone_cohort_floor_twenty_is_ten :
    systemone_cohort_floor 20 = 10 := by decide

theorem systemone_promotion_ready_implies_all_checks :
    ∀ (total high low minSamples : Nat)
      (avgLift highAvgPos winRateNonneg pfLift calibration brierBeats singleProvider : Bool),
      systemone_promotion_ready total high low minSamples avgLift highAvgPos winRateNonneg
        pfLift calibration brierBeats singleProvider = true →
      avgLift = true ∧ highAvgPos = true ∧ winRateNonneg = true ∧ pfLift = true ∧
        calibration = true ∧ brierBeats = true ∧ singleProvider = true := by
  intro total high low minSamples avgLift highAvgPos winRateNonneg pfLift calibration
    brierBeats singleProvider h
  cases avgLift <;> cases highAvgPos <;> cases winRateNonneg <;> cases pfLift <;>
    cases calibration <;> cases brierBeats <;> cases singleProvider <;>
    simp [systemone_promotion_ready] at h ⊢

theorem systemone_promotion_ready_one_vs_twenty_nine_blocked :
    systemone_promotion_ready 30 1 29 30 true true true true true true true = false := by
  decide

theorem systemone_promotion_ready_balanced_witness :
    systemone_promotion_ready 20 10 10 20 true true true true true true true = true := by
  decide

theorem systemone_promotion_ready_any_false_check_blocks :
    ∀ (total high low minSamples : Nat),
      systemone_promotion_ready total high low minSamples false true true true true true true =
        false ∧
      systemone_promotion_ready total high low minSamples true false true true true true true =
        false ∧
      systemone_promotion_ready total high low minSamples true true false true true true true =
        false ∧
      systemone_promotion_ready total high low minSamples true true true false true true true =
        false ∧
      systemone_promotion_ready total high low minSamples true true true true false true true =
        false ∧
      systemone_promotion_ready total high low minSamples true true true true true false true =
        false ∧
      systemone_promotion_ready total high low minSamples true true true true true true false =
        false := by
  intro total high low minSamples
  simp [systemone_promotion_ready]

/-! ## Normal-lane 1h fee-decay EXIT (#575) -/

theorem fee_decay_peak_unmeasured_preserves :
    ∀ (prev current : Nat), fee_decay_peak prev current false = prev := by
  intro prev current
  simp [fee_decay_peak]

theorem fee_decay_peak_measured_monotone :
    ∀ (prev current : Nat), prev ≤ fee_decay_peak prev current true := by
  intro prev current
  simp [fee_decay_peak, Nat.le_max_left]

theorem fee_decay_peak_measured_raises : fee_decay_peak 100 250 true = 250 := by decide

theorem fee_decay_peak_measured_keeps_higher : fee_decay_peak 250 100 true = 250 := by decide

theorem fee_decay_disabled_never_fires :
    fee_decay_fires false true true false true 900000 900000 10000 2499 2500 = false := by decide

theorem fee_decay_non_normal_lane_never_fires :
    fee_decay_fires true false true false true 900000 900000 10000 2499 2500 = false := by decide

theorem fee_decay_unmeasured_never_fires :
    fee_decay_fires true true false false true 900000 900000 10000 2499 2500 = false := by decide

theorem fee_decay_immature_never_fires :
    fee_decay_fires true true true false true 899999 900000 10000 2499 2500 = false := by decide

theorem fee_decay_zero_peak_never_fires :
    fee_decay_fires true true true false true 900000 900000 0 0 2500 = false := by decide

theorem fee_decay_zero_bps_never_fires :
    fee_decay_fires true true true false true 900000 900000 10000 0 0 = false := by decide

theorem fee_decay_at_threshold_holds :
    fee_decay_fires true true true false true 900000 900000 10000 2500 2500 = false := by decide

theorem fee_decay_below_threshold_fires :
    fee_decay_fires true true true false true 900000 900000 10000 2499 2500 = true := by decide

theorem fee_decay_hold_bias_suppresses_in_range_non_underwater :
    fee_decay_fires true true true true true 900000 900000 10000 2499 2500 = false := by decide

theorem fee_decay_hold_bias_does_not_suppress_oor_or_underwater :
    fee_decay_fires true true true true false 900000 900000 10000 2499 2500 = true := by decide

/-! ## Positive-PnL-floored trailing take-profit -/

theorem trailing_tp_armed_at_activation :
    trailing_tp_armed 10000 10500 10000 500 = true := by decide

theorem trailing_tp_armed_below_activation :
    trailing_tp_armed 10000 10499 10000 500 = false := by decide

theorem trailing_tp_armed_gap_up_uses_current :
    trailing_tp_armed 10000 10600 10000 500 = true := by decide

theorem trailing_tp_fires_at_trail_trigger :
    trailing_tp_fires true true 10000 10300 10500 500 200 0 = true := by decide

theorem trailing_tp_holds_one_cent_above_trigger :
    trailing_tp_fires true true 10000 10301 10500 500 200 0 = false := by decide

theorem trailing_tp_unarmed_never_fires :
    trailing_tp_fires true true 10000 10300 10499 500 200 0 = false := by decide

theorem trailing_tp_below_profit_floor_never_fires :
    trailing_tp_fires true true 10000 9500 10600 500 200 0 = false := by decide

theorem trailing_tp_break_even_never_fires :
    trailing_tp_fires true true 10000 10000 10600 500 200 0 = false := by decide

theorem trailing_tp_at_floor_fires_despite_deep_retrace :
    trailing_tp_fires true true 10000 10010 10600 500 200 0 = true := by decide

theorem trailing_tp_floor_dominates_trigger :
    trailing_tp_fires true true 10000 10020 10500 500 495 0 = false := by decide

theorem trailing_tp_floor_exact_fires :
    trailing_tp_fires true true 10000 10010 10500 500 495 0 = true := by decide

theorem trailing_tp_zero_activation_disabled :
    trailing_tp_fires true true 10000 10300 10500 0 200 0 = false := by decide

theorem trailing_tp_zero_drop_disabled :
    trailing_tp_fires true true 10000 10300 10500 500 0 0 = false := by decide

theorem trailing_tp_drop_equal_activation_disabled :
    trailing_tp_fires true true 10000 10300 10500 500 500 0 = false := by decide

theorem trailing_tp_drop_above_activation_disabled :
    trailing_tp_fires true true 10000 10300 10500 500 501 0 = false := by decide

theorem trailing_tp_unusable_basis_never_fires :
    trailing_tp_fires false true 10000 10300 10500 500 200 0 = false := by decide

theorem trailing_tp_unknown_min_net_never_fires :
    trailing_tp_fires true false 10000 10300 10500 500 200 0 = false := by decide

theorem trailing_tp_min_net_met_fires :
    trailing_tp_fires true true 10000 10300 10500 500 200 300 = true := by decide

theorem trailing_tp_min_net_unmet_holds :
    trailing_tp_fires true true 10000 10300 10500 500 200 301 = false := by decide

theorem trailing_tp_min_net_at_floor_met_fires :
    trailing_tp_fires true true 10000 10010 10600 500 200 10 = true := by decide

theorem trailing_tp_min_net_at_floor_unmet_holds :
    trailing_tp_fires true true 10000 10010 10600 500 200 11 = false := by decide

/-! ## Launch stale out-of-range no-fee EXIT -/

theorem launch_stale_no_fee_disabled_never_fires :
    ∀ (oor fresh known : Bool) (now fee : Nat),
      launch_stale_no_fee_fires oor fresh known 0 now 0 fee = false := by
  intro oor fresh known now fee
  simp [launch_stale_no_fee_fires]

theorem launch_stale_no_fee_requires_out_of_range :
    ∀ (fresh known : Bool) (oorMs now stale fee : Nat),
      launch_stale_no_fee_fires false fresh known oorMs now stale fee = false := by
  intro fresh known oorMs now stale fee
  simp [launch_stale_no_fee_fires]

theorem launch_stale_no_fee_requires_fresh_measured :
    ∀ (oor known : Bool) (oorMs now stale fee : Nat),
      launch_stale_no_fee_fires oor false known oorMs now stale fee = false := by
  intro oor known oorMs now stale fee
  simp [launch_stale_no_fee_fires]

theorem launch_stale_no_fee_requires_known_fees :
    ∀ (oor fresh : Bool) (oorMs now stale fee : Nat),
      launch_stale_no_fee_fires oor fresh false oorMs now stale fee = false := by
  intro oor fresh oorMs now stale fee
  simp [launch_stale_no_fee_fires]

theorem launch_stale_no_fee_respects_min_duration :
    launch_stale_no_fee_fires true true true 0 1199999 20 0 = false := by decide

theorem launch_stale_no_fee_fires_at_exact_threshold_zero_fees :
    launch_stale_no_fee_fires true true true 0 1200000 20 0 = true := by decide

theorem launch_stale_no_fee_fires_at_dust_floor :
    launch_stale_no_fee_fires true true true 0 1200000 20 1 = true := by decide

theorem launch_stale_no_fee_healthy_fees_never_fire :
    ∀ (oor fresh known : Bool) (oorMs now stale : Nat) (fee : Nat),
      launch_stale_no_fee_fires oor fresh known oorMs now stale (fee + 2) = false := by
  intro oor fresh known oorMs now stale fee
  simp [launch_stale_no_fee_fires]

/-! ## Launch-mode exit rule set (launch-exit family) -/

theorem launch_timebox_exact_boundary_fires :
    launch_timebox_fires 21600000 0 21600000 = true := by decide

theorem launch_timebox_one_ms_early_quiet :
    launch_timebox_fires 21599999 0 21600000 = false := by decide

theorem launch_timebox_clock_before_open_quiet :
    ∀ (now created timebox : Nat), now < created →
      launch_timebox_fires now created timebox = false := by
  intro now created timebox h
  simp [launch_timebox_fires, Nat.not_le.mpr h]

theorem launch_volume_decay_at_threshold_holds :
    launch_volume_decay_fires true true 10000 1000 1000 = false := by decide

theorem launch_volume_decay_below_threshold_fires :
    launch_volume_decay_fires true true 10000 999 1000 = true := by decide

theorem launch_volume_decay_unknown_never_fires :
    ∀ (peak current bps : Nat) (known : Bool),
      launch_volume_decay_fires false known peak current bps = false ∧
      launch_volume_decay_fires known false peak current bps = false := by
  intro peak current bps known
  simp [launch_volume_decay_fires]

theorem launch_drawdown_at_threshold_fires :
    launch_drawdown_fires true 2500 10000 7500 = true := by decide

theorem launch_drawdown_one_cent_above_holds :
    launch_drawdown_fires true 2500 10000 7501 = false := by decide

theorem launch_drawdown_zero_bps_never_fires :
    ∀ (known : Bool) (peak current : Nat),
      launch_drawdown_fires known 0 peak current = false := by
  intro known peak current
  simp [launch_drawdown_fires]

theorem launch_drawdown_out_of_range_bps_never_fires :
    ∀ (peak current : Nat),
      launch_drawdown_fires true 10001 peak current = false := by
  intro peak current
  simp [launch_drawdown_fires]

theorem launch_exit_healthy_quiet :
    launch_exit_reason false false false false false false
      3600000 0 21600000 0 0 0 0 0 0 0 0 = 0 := by decide

theorem launch_exit_timebox_beats_all :
    launch_exit_reason true true true true true true
      36000000 0 21600000 10000 0 1000 10000 100 2500 0 20 = 1 := by decide

theorem launch_exit_volume_decay_beats_drawdown_feeil_stale :
    launch_exit_reason true true true true true true
      1000 0 21600000 10000 0 1000 10000 100 2500 0 20 = 2 := by decide

theorem launch_exit_drawdown_beats_feeil_stale :
    launch_exit_reason true true true true true true
      1000 0 21600000 0 0 1000 10000 100 2500 0 20 = 3 := by decide

theorem launch_exit_fee_il_beats_stale :
    launch_exit_reason true true true true true true
      1000 0 21600000 0 0 1000 10000 10000 2500 0 20 = 4 := by decide

theorem launch_exit_stale_last_resort :
    launch_exit_reason false true false false true true
      1200000 0 21600000 0 0 0 0 0 0 0 20 = 5 := by decide

/-! ## AX-Y: below-market entry-band margin contract (PR #761)

The live-only break: a dip band ending at `active - 1` is "wholly below
market" by the letter but leaves the guard no active-bin slippage margin, and
a single-sided-X deposit into a below-market band landed 0/0 tokens on-chain
(2026-12-15 zero-fill incident). Three planners (`planTpRearm`,
`limitProxyDip`, `resolveRunnerBandGeometry`) now clamp to one shared floor;
`fitsBelowMarketBand` and the guard's `supported()` budget are the same
predicate, so a clamped planner can never emit a band the guard rejects.
-/

/-- `decide p = decide q` from a propositional equivalence (Lean core has no
generic bridging lemma usable with `simp` on symbolic comparisons). -/
private theorem decide_bridge {p q : Prop} [Decidable p] [Decidable q] (h : p ↔ q) :
    decide p = decide q := by
  by_cases hp : p
  · have hq : q := h.mp hp
    simp [hp, hq]
  · have hq : ¬ q := fun x => hp (h.mpr x)
    simp [hp, hq]

/-- `fitsBelowMarketBand` as a proposition (the Bool form is `decide` of it). -/
private theorem fits_true_iff (dip : Int) (hw : Nat) :
    fits_below_market_band dip hw = true ↔
      1 + entry_empty_bin_margin ≤ -dip - Int.ofNat hw := by
  unfold fits_below_market_band
  exact ⟨of_decide_eq_true, decide_eq_true⟩

/-- The guard's budget (`active - upper - 1`) accepts a band exactly when
`fitsBelowMarketBand` says it fits — margin included. -/
theorem guard_budget_iff_fits (dip : Int) (hw : Nat) :
    (1 ≤ guard_below_market_bins dip hw) ↔
      1 + entry_empty_bin_margin ≤ -dip - Int.ofNat hw := by
  unfold guard_below_market_bins entry_empty_bin_margin
  omega

/-- The budget named `guard_below_market_bins` really is `active - upper - 1`
for a band anchored at `dip` with `hw` half-width. -/
theorem guard_budget_eq_active_minus_upper (active dip : Int) (hw : Nat) :
    active - (active + dip + Int.ofNat hw) - 1 = guard_below_market_bins dip hw := by
  unfold guard_below_market_bins
  omega

/-- The band-fits predicate IS the guard's acceptance predicate. -/
theorem guard_agrees_with_fits (dip : Int) (hw : Nat) :
    fits_below_market_band dip hw = guard_accepts_below_market_band dip hw := by
  unfold guard_accepts_below_market_band
  exact decide_bridge (guard_budget_iff_fits dip hw).symm

/-- Deeper is never rejected: a band that fits keeps fitting when pushed
further below market. -/
theorem fits_monotone (dip' dip : Int) (hw : Nat) (hle : dip' ≤ dip)
    (h : fits_below_market_band dip hw = true) : fits_below_market_band dip' hw = true :=
  (fits_true_iff dip' hw).mpr (by
    have hd : 1 + entry_empty_bin_margin ≤ -dip - Int.ofNat hw := (fits_true_iff dip hw).mp h
    omega)

/-- `minDipOffsetBins(halfWidth)` is accepted by the guard (the floor is legal). -/
theorem floor_dip_offset_fits (hw : Nat) :
    fits_below_market_band (min_dip_offset_bins hw) hw = true :=
  (fits_true_iff _ hw).mpr (by unfold min_dip_offset_bins entry_empty_bin_margin; omega)

/-- The shared clamp only ever deepens a planned offset. -/
theorem clamp_never_shallower_than_floor (raw : Int) (hw : Nat) :
    clamp_dip_offset_to_guard raw hw ≤ min_dip_offset_bins hw := by
  unfold clamp_dip_offset_to_guard
  exact Int.min_le_right _ _

/-- An offset already deep enough passes through the clamp untouched. -/
theorem clamp_passthrough_when_already_deep (raw : Int) (hw : Nat)
    (h : raw ≤ min_dip_offset_bins hw) : clamp_dip_offset_to_guard raw hw = raw := by
  unfold clamp_dip_offset_to_guard
  exact Int.min_eq_left h

/-- The margin contract: a clamped planner can never emit a band the
`fitsBelowMarketBand` predicate rejects — for every raw offset and width. -/
theorem clamped_planner_never_rejected (raw : Int) (hw : Nat) :
    fits_below_market_band (clamp_dip_offset_to_guard raw hw) hw = true :=
  fits_monotone _ (min_dip_offset_bins hw) hw (clamp_never_shallower_than_floor raw hw)
    (floor_dip_offset_fits hw)

/-- ... and therefore never a band the guard (which also refuses a zero-bin
slippage budget) rejects. -/
theorem clamped_planner_never_rejected_by_guard (raw : Int) (hw : Nat) :
    guard_accepts_below_market_band (clamp_dip_offset_to_guard raw hw) hw = true := by
  rw [← guard_agrees_with_fits]
  exact clamped_planner_never_rejected raw hw

/-- Must-fail control (proof-carrying): the unmargined floor `-(hw + 1)` — the
shape PR #761 shipped — is rejected for EVERY half width, so the extra empty
bin is load-bearing rather than decorative. -/
theorem unmargined_floor_rejected (hw : Nat) :
    fits_below_market_band (min_dip_offset_bins hw + 1) hw = false := by
  have h : ¬ (1 + entry_empty_bin_margin ≤ -(min_dip_offset_bins hw + 1) - Int.ofNat hw) := by
    unfold min_dip_offset_bins entry_empty_bin_margin
    omega
  unfold fits_below_market_band
  exact decide_eq_false h

/-- Must-fail control (live shape): a 2-bin-wide band ending AT `active - 1`
(offset -3) is rejected by the predicate and by the guard. -/
theorem band_flush_below_active_rejected : fits_below_market_band (-3) 2 = false := by decide
theorem guard_rejects_band_flush_below_active :
    guard_accepts_below_market_band (-3) 2 = false := by decide

/-- One bin deeper (offset -4) is the first shape the guard accepts. -/
theorem guard_accepts_one_bin_deeper : guard_accepts_below_market_band (-4) 2 = true := by decide

/-- Concrete floor vectors: `-(hw + 2)` with the margin of 1 included. -/
theorem min_dip_offset_two_bin_band : min_dip_offset_bins 2 = -4 := by decide
theorem min_dip_offset_zero_width : min_dip_offset_bins 0 = -2 := by decide

/-! ## P0-1: funded single-sided entry bounds + OOR-side classification

Ported from `resolveFundedBinBounds` / `classifyOorSide` in
`engine/entry-range-guard.ts` (PR #887). A single-sided deposit funds only the
side of the active bin that holds its leg, so the planned band clamps to the
funded bins; a FORCED single-sided band that overhangs the active bin clamps
with `entry_empty_bin_margin` (1) empty bin of margin so it keeps the boundary
the range guard requires, while bands already strictly below/above the active
bin stay untouched. `classify_oor_side` reports 0 in range, 1 above, 2 below. -/

theorem funded_two_sided_lower_unchanged (forced : Bool) (lower active : Int) :
    funded_lower_bin 0 forced lower active = lower := by
  rfl

theorem funded_two_sided_upper_unchanged (forced : Bool) (upper active : Int) :
    funded_upper_bin 0 forced upper active = upper := by
  rfl

theorem funded_two_sided_valid (forced : Bool) (lower upper active : Int)
    (h : lower ≤ upper) :
    funded_bounds_valid 0 forced lower upper active = true := by
  unfold funded_bounds_valid funded_lower_bin funded_upper_bin
  simp [h]

theorem single_sided_y_upper_clamps_at_active (upper active : Int) :
    funded_upper_bin 1 false upper active = min upper active := by
  rfl

theorem single_sided_x_lower_clamps_at_active (lower active : Int) :
    funded_lower_bin 2 false lower active = max lower active := by
  rfl

theorem forced_y_overhang_clamps_with_margin (upper active : Int)
    (h : active ≤ upper) :
    funded_upper_bin 1 true upper active = active - 1 - entry_empty_bin_margin := by
  unfold funded_upper_bin
  simp [h]

theorem forced_y_already_below_unchanged (upper active : Int) (h : upper < active) :
    funded_upper_bin 1 true upper active = upper := by
  unfold funded_upper_bin
  have hn : ¬ active ≤ upper := by omega
  simp [hn]

theorem forced_y_strictly_below_active (upper active : Int) :
    funded_upper_bin 1 true upper active < active := by
  unfold funded_upper_bin entry_empty_bin_margin
  by_cases h : active ≤ upper
  · simp [h]
    omega
  · have hu : upper < active := by omega
    simp [h, hu]

theorem forced_x_overhang_clamps_with_margin (lower active : Int)
    (h : lower ≤ active) :
    funded_lower_bin 2 true lower active = active + 1 + entry_empty_bin_margin := by
  unfold funded_lower_bin
  simp [h]

theorem forced_x_already_above_unchanged (lower active : Int) (h : active < lower) :
    funded_lower_bin 2 true lower active = lower := by
  unfold funded_lower_bin
  have hn : ¬ lower ≤ active := by omega
  simp [hn]

theorem forced_x_strictly_above_active (lower active : Int) :
    active < funded_lower_bin 2 true lower active := by
  unfold funded_lower_bin entry_empty_bin_margin
  by_cases h : lower ≤ active
  · simp [h]
    omega
  · have hl : active < lower := by omega
    simp [h, hl]

theorem inverted_range_invalid (mode : Nat) (forced : Bool) (lower upper active : Int)
    (h : upper < lower) :
    funded_bounds_valid mode forced lower upper active = false := by
  unfold funded_bounds_valid
  have hn : ¬ lower ≤ upper := by omega
  simp [hn]

theorem funded_two_sided_pin_valid :
    funded_bounds_valid 0 false 4966 5034 5000 = true := by decide

theorem funded_two_sided_pin_bounds :
    funded_lower_bin 0 false 4966 5000 = 4966 ∧
      funded_upper_bin 0 false 5034 5000 = 5034 := by decide

theorem funded_single_sided_y_pilly_pin :
    funded_lower_bin 1 false (-484) (-450) = -484 ∧
      funded_upper_bin 1 false (-416) (-450) = -450 ∧
      funded_bounds_valid 1 false (-484) (-416) (-450) = true := by decide

theorem funded_single_sided_x_symmetric_pin :
    funded_lower_bin 2 false 4966 5000 = 5000 ∧
      funded_upper_bin 2 false 5034 5000 = 5034 ∧
      funded_bounds_valid 2 false 4966 5034 5000 = true := by decide

theorem funded_forced_y_overhang_pin :
    funded_lower_bin 1 true 4980 5000 = 4980 ∧
      funded_upper_bin 1 true 5020 5000 = 4998 ∧
      funded_bounds_valid 1 true 4980 5020 5000 = true := by decide

theorem funded_forced_y_already_below_pin :
    funded_upper_bin 1 true 4978 5000 = 4978 ∧
      funded_bounds_valid 1 true 4970 4978 5000 = true := by decide

theorem funded_forced_x_overhang_pin :
    funded_lower_bin 2 true 4980 5000 = 5002 ∧
      funded_upper_bin 2 true 5020 5000 = 5020 ∧
      funded_bounds_valid 2 true 4980 5020 5000 = true := by decide

theorem funded_forced_x_already_above_pin :
    funded_lower_bin 2 true 5002 5000 = 5002 ∧
      funded_bounds_valid 2 true 5002 5020 5000 = true := by decide

theorem funded_forced_y_no_room_invalid_pin :
    funded_bounds_valid 1 true 4999 5020 5000 = false := by decide

theorem funded_forced_x_no_room_invalid_pin :
    funded_bounds_valid 2 true 4980 5001 5000 = false := by decide

theorem funded_single_sided_y_wholly_above_invalid_pin :
    funded_bounds_valid 1 false 5006 5016 5000 = false := by decide

theorem funded_single_sided_x_wholly_below_invalid_pin :
    funded_bounds_valid 2 false 4980 4994 5000 = false := by decide

theorem funded_inverted_range_invalid_pin :
    funded_bounds_valid 0 false 5020 4980 5000 = false := by decide

theorem funded_single_sided_y_upper_edge_pin :
    funded_upper_bin 1 false 5000 5000 = 5000 ∧
      funded_bounds_valid 1 false 4980 5000 5000 = true := by decide

theorem funded_forced_y_upper_edge_pin :
    funded_upper_bin 1 true 5000 5000 = 4998 ∧
      funded_bounds_valid 1 true 4980 5000 5000 = true := by decide

theorem funded_single_sided_x_lower_edge_pin :
    funded_lower_bin 2 false 5000 5000 = 5000 ∧
      funded_bounds_valid 2 false 5000 5020 5000 = true := by decide

theorem funded_forced_x_lower_edge_pin :
    funded_lower_bin 2 true 5000 5000 = 5002 ∧
      funded_bounds_valid 2 true 5000 5020 5000 = true := by decide

theorem forced_y_overhang_margin_pin :
    (5000 : Int) - funded_upper_bin 1 true 5020 5000 - 1 = entry_empty_bin_margin := by decide

theorem forced_x_overhang_margin_pin :
    funded_lower_bin 2 true 4980 5000 - (5000 : Int) - 1 = entry_empty_bin_margin := by decide

theorem classify_oor_side_pilly_pins :
    classify_oor_side (-484) (-450) (-427) = 1 ∧
      classify_oor_side (-484) (-450) (-450) = 0 ∧
      classify_oor_side (-484) (-450) (-460) = 0 ∧
      classify_oor_side (-484) (-450) (-485) = 2 := by decide

theorem classify_oor_side_boundary_pins :
    classify_oor_side 4980 5020 5021 = 1 ∧
      classify_oor_side 4980 5020 4979 = 2 ∧
      classify_oor_side 4980 5020 5000 = 0 ∧
      classify_oor_side 4980 5020 4980 = 0 ∧
      classify_oor_side 4980 5020 5020 = 0 := by decide

theorem classify_oor_side_above_iff (lower upper active : Int)
    (h : upper < active) : classify_oor_side lower upper active = 1 := by
  unfold classify_oor_side
  simp [h]

theorem classify_oor_side_below_iff (lower upper active : Int)
    (h : active < lower) (hle : lower ≤ upper) :
    classify_oor_side lower upper active = 2 := by
  unfold classify_oor_side
  have hn : ¬ upper < active := by omega
  simp [h, hn]

theorem classify_oor_side_in_range_iff (lower upper active : Int)
    (hlo : lower ≤ active) (hhi : active ≤ upper) :
    classify_oor_side lower upper active = 0 := by
  unfold classify_oor_side
  have h1 : ¬ upper < active := by omega
  have h2 : ¬ active < lower := by omega
  simp [h1, h2]

/-! ## Settlement sale-impact probe: three-quote budget + dust-floor liveness

`dyadicSaleProbe` walks a fixed ½/¼/⅛ divisor list after the full-size quote,
takes the first within-cap prefix, remembers the smallest breaching-but-
quotable probe as the dust floor, and skips a probe that fails to quote. It
can never spend more than three extra quotes, and it never strands the
position while any probe is quotable. -/

/-- The divisor list is the fixed 3-element constant, so the extra-quote budget
is exactly three. -/
theorem probe_divisor_count : settlement_probe_divisors.length = 3 := by decide
theorem probe_quote_budget_is_three : settlement_probe_quote_budget = 3 := by decide

/-- ½, ¼, ⅛ of 1000 are the dyadic prefixes the engine quotes. -/
theorem probe_chunk_dyadic_prefixes :
    settlement_probe_divisors.map (fun d => (1000 : Nat) / d) = [500, 250, 125] := by decide

/-- The probe loop can attempt at most three chunks: never more extra quotes
than the divisor list holds. -/
theorem probe_attempts_within_budget (amount : Nat) :
    (settlement_probe_chunks amount).length ≤ settlement_probe_quote_budget := by
  unfold settlement_probe_chunks settlement_probe_quote_budget
  refine Nat.le_trans (List.length_filter_le _ _) ?_
  simp [settlement_probe_divisors]

/-- Full-size quote plus probes stays inside the 4-quote total budget. -/
theorem probe_attempts_after_full_quote (amount : Nat) :
    (settlement_probe_chunks amount).length + 1 ≤ settlement_probe_quote_budget + 1 :=
  Nat.succ_le_succ (probe_attempts_within_budget amount)

/-- The resolver returns nothing exactly when no probe was quotable and no
floor was carried in. -/
theorem resolve_probe_none_iff :
    ∀ (probes : List (Nat × ProbeOutcome)) (floor : Option Nat),
      resolve_probe_aux probes floor = none ↔
        (floor = none ∧ ∀ p ∈ probes, p.2 = ProbeOutcome.failed) := by
  intro probes
  induction probes with
  | nil => intro floor; simp [resolve_probe_aux]
  | cons x rest ih =>
      intro floor
      obtain ⟨chunk, outcome⟩ := x
      cases outcome <;> simp [resolve_probe_aux, ih]

/-- Never strands: if any probe is quotable (within the cap or breaching as the
dust floor), the resolver selects a sale chunk — the ⅛ floor sells anyway. -/
theorem resolve_probe_never_strands
    (probes : List (Nat × ProbeOutcome)) (floor : Option Nat)
    (h : ∃ p ∈ probes, p.2 ≠ ProbeOutcome.failed) :
    (resolve_probe_aux probes floor).isSome = true := by
  have hne : resolve_probe_aux probes floor ≠ none := by
    intro hc
    obtain ⟨_, hall⟩ := (resolve_probe_none_iff probes floor).mp hc
    obtain ⟨p, hp, hnf⟩ := h
    exact hnf (hall p hp)
  cases hv : resolve_probe_aux probes floor with
  | none => exact absurd hv hne
  | some _ => rfl

/-- The largest within-cap prefix wins over a smaller one. -/
theorem resolve_probe_within_cap_wins :
    resolve_probe_aux [(500, .breaching), (250, .withinCap), (125, .breaching)] none =
      some 250 := by decide

/-- With every probe breaching, the SMALLEST (⅛) becomes the dust floor. -/
theorem resolve_probe_dust_floor_smallest_breaching :
    resolve_probe_aux [(500, .breaching), (250, .breaching), (125, .breaching)] none =
      some 125 := by decide

/-- A probe that fails to quote is skipped, not treated as a breach. -/
theorem resolve_probe_failed_probe_skipped :
    resolve_probe_aux [(500, .failed), (250, .withinCap)] none = some 250 := by decide

/-- Must-fail shape: with every probe unquotable and nothing carried in, the
resolution fails closed (the caller's retryable path), never a silent sale. -/
theorem resolve_probe_all_failed_strands :
    resolve_probe_aux [(500, .failed), (250, .failed), (125, .failed)] none = none := by
  decide

/-- A carried floor survives later probe failures, so a quotable ½ is never
lost to an ⅛ that could not quote. -/
theorem resolve_probe_carried_floor_survives_failure :
    resolve_probe_aux [(500, .breaching), (250, .failed), (125, .failed)] none =
      some 500 := by decide

/-! ## Pool-score integer penalty tiers: worst-tier-wins algebra

The six tier predicates and the final clamp already carry Lean twins
(`pool_score_penalty_bps` / `pool_score_final`); these laws close the structure
around them: the tier set is a `min` (worst tier wins), and the final score is
monotone in both inputs. -/

/-- Worst tier wins: the thin tier (2500) beats the young tier (7000). -/
theorem pool_score_worst_tier_thin_beats_young :
    pool_score_penalty_bps (true) (500) (1000) (50) (200) (true) (true) (1) (false) (0) (1000) =
      2500 := by decide

/-- Worst tier wins: the young tier (7000) beats the history tier (9000). -/
theorem pool_score_worst_tier_young_beats_history :
    pool_score_penalty_bps (true) (50000) (1000) (50) (200) (true) (true) (0) (true) (1) (1000) =
      7000 := by decide

/-- Worst tier wins: the wash tier (5000) beats the fee tier (6000). -/
theorem pool_score_worst_tier_fee_beats_wash :
    pool_score_penalty_bps (true) (2000) (1000) (9999) (200) (true) (true) (720) (false) (0)
      (200000) = 5000 := by decide

/-- `min a c ≤ min b d` from `a ≤ b` and `c ≤ d` (Lean core has no generic
Nat min monotonicity lemma). -/
private theorem min_le_min_of_le (a b c d : Nat) (h1 : a ≤ b) (h2 : c ≤ d) :
    min a c ≤ min b d := by
  by_cases hac : a ≤ c
  · by_cases hbd : b ≤ d
    · rw [Nat.min_eq_left hac, Nat.min_eq_left hbd]; omega
    · rw [Nat.min_eq_left hac, Nat.min_eq_right (by omega)]; omega
  · by_cases hbd : b ≤ d
    · rw [Nat.min_eq_right (by omega), Nat.min_eq_left hbd]; omega
    · rw [Nat.min_eq_right (by omega), Nat.min_eq_right (by omega)]; omega

/-- A zero penalty tier scales the weighted score to zero (no free score). -/
theorem pool_score_final_zero_penalty_zero : ∀ (w : Nat), pool_score_final w 0 = 0 := by
  intro w
  simp [pool_score_final]

/-- A worse penalty tier never raises the final score. -/
theorem pool_score_final_antitone_penalty : ∀ (w p1 p2 : Nat), p1 ≤ p2 →
    pool_score_final w p1 ≤ pool_score_final w p2 := by
  intro w p1 p2 h
  unfold pool_score_final
  exact min_le_min_of_le 10000 10000 (w * p1 / 10000) (w * p2 / 10000)
    (Nat.le_refl 10000) (Nat.div_le_div_right (Nat.mul_le_mul_left w h))

/-- A higher weighted score never lowers the final score. -/
theorem pool_score_final_monotone_weight : ∀ (w1 w2 p : Nat), w1 ≤ w2 →
    pool_score_final w1 p ≤ pool_score_final w2 p := by
  intro w1 w2 p h
  unfold pool_score_final
  exact min_le_min_of_le 10000 10000 (w1 * p / 10000) (w2 * p / 10000)
    (Nat.le_refl 10000) (Nat.div_le_div_right (Nat.mul_le_mul_right p h))

/-- With a bounded penalty tier, the final score can never exceed the raw
weighted score or the 100.00 ceiling. -/
theorem pool_score_final_within_penalty_bound : ∀ (w p : Nat), p ≤ 10000 →
    pool_score_final w p ≤ min 10000 w := by
  intro w p hp
  unfold pool_score_final
  refine min_le_min_of_le 10000 10000 (w * p / 10000) w (Nat.le_refl 10000) ?_
  have hdiv : w * p / 10000 ≤ w * 10000 / 10000 :=
    Nat.div_le_div_right (Nat.mul_le_mul_left w hp)
  simpa using hdiv

/-! ## Cooldown merge: the REASON follows the horizon winner, a tie keeps it

`mergePoolCooldown` (engine/cooldown.ts) is an INSERT OR REPLACE behind two
positions on one pool exiting in one cycle. The horizon and OOR count merge by
max; the reason must follow that same winner, including the TIE case — the
case a low-yield exit's static fallback duration reproduces exactly.
-/

/-- A horizon TIE keeps the persisted reason (an OOR cooldown is not
relabelled low-yield by a same-duration second exit). -/
theorem cooldown_merge_reason_tie_keeps_existing :
    cooldown_merge_keeps_existing_reason 400 400 = true := by decide

/-- A strictly SHORTER candidate never relabels the persisted cooldown. -/
theorem cooldown_merge_reason_shorter_keeps_existing :
    cooldown_merge_keeps_existing_reason 400 200 = true := by decide

/-- A strictly LONGER candidate does win its reason (the merge is not inert). -/
theorem cooldown_merge_reason_longer_takes_candidate :
    cooldown_merge_keeps_existing_reason 400 800 = false := by decide

/-- The reason merge agrees with the horizon merge: the persisted reason is
kept exactly when the existing horizon is the merged one. -/
theorem cooldown_merge_reason_follows_horizon_winner :
    ∀ (existing candidate : Nat),
      (cooldown_merge_until existing candidate = existing) =
        cooldown_merge_keeps_existing_reason existing candidate := by
  intro existing candidate
  unfold cooldown_merge_until cooldown_merge_keeps_existing_reason
  by_cases h : candidate ≤ existing
  · rw [Nat.max_eq_left h]; simp [h]
  · have hlt : existing ≤ candidate := by omega
    have hne : candidate ≠ existing := by omega
    rw [Nat.max_eq_right (by omega)]; simp [h, hne]

/-! ## Token-block read-side base-leg exemption (`tokenBlockRowBlocksEnter`) -/

/-- A base leg (SOL or allowlisted stablecoin) is never blocked by a
`token_block` / `token_rug_block` metadata row on read, even when an unexpired
row exists (e.g. written under `STABLECOIN_MINTS=""` before restoring defaults).
Quantified over every row presence and timestamp — pure Bool reduction. -/
theorem token_block_never_blocks_base_leg :
    ∀ (has_row : Bool) (now_ms expires_ms : Nat),
      token_block_row_blocks_enter true has_row now_ms expires_ms = false := by
  intro has_row now_ms expires_ms
  cases has_row <;> rfl

/-- An absent metadata row never blocks ENTER, for any mint or timestamp. -/
theorem token_block_absent_row_never_blocks :
    ∀ (mint_is_base : Bool) (now_ms expires_ms : Nat),
      token_block_row_blocks_enter mint_is_base false now_ms expires_ms = false := by
  intro mint_is_base now_ms expires_ms
  cases mint_is_base <;> rfl

/-- A non-base leg with an active row strictly before expiry IS blocked (the
gate is not inert — negative-side liveness pin). -/
theorem token_block_nonbase_active_before_expiry_blocks :
    ∀ (now_ms expires_ms : Nat), now_ms < expires_ms →
      token_block_row_blocks_enter false true now_ms expires_ms = true := by
  intro now_ms expires_ms h
  simp [token_block_row_blocks_enter, h]

/-- At the exact expiry timestamp (`now == expires`) the block has lapsed
(strict `<` — never blocks on the boundary instant). -/
theorem token_block_at_expiry_lapsed :
    token_block_row_blocks_enter false true 1000 1000 = false := by decide

/-- One millisecond before expiry an active non-base row still blocks. -/
theorem token_block_one_ms_before_expiry_blocks :
    token_block_row_blocks_enter false true 999 1000 = true := by decide

/-- An active unexpired row on a base leg never blocks (closed pin). -/
theorem token_block_base_unexpired_row_skipped :
    token_block_row_blocks_enter true true 999 1000 = false := by decide

/-! ## Market-stage ENTER posture (Issue #574 Slice 3) -/

/-- A disabled policy has no opinion for every stage code. -/
theorem market_stage_disabled_allows :
    ∀ (stage_code : Nat), market_stage_entry_action false stage_code = 0 := by
  intro stage_code
  rfl

/-- A disabled policy never blocks ENTER. -/
theorem market_stage_disabled_never_blocks :
    ∀ (stage_code : Nat), market_stage_blocks_enter false stage_code = false := by
  intro stage_code
  rfl

/-- Unknown stage (code 0) never blocks or throttles ENTER. -/
theorem market_stage_unknown_allows : market_stage_entry_action true 0 = 0 := by decide

/-- Growth stage (code 1) never blocks or throttles ENTER. -/
theorem market_stage_growth_allows : market_stage_entry_action true 1 = 0 := by decide

/-- Reversal stage (code 2) never blocks or throttles ENTER. -/
theorem market_stage_reversal_allows : market_stage_entry_action true 2 = 0 := by decide

/-- Thin stage (code 3) throttles ENTER. -/
theorem market_stage_thin_throttles : market_stage_entry_action true 3 = 1 := by decide

/-- Crash stage (code 4) blocks ENTER. -/
theorem market_stage_crash_blocks : market_stage_entry_action true 4 = 2 := by decide

/-- Thin throttles only: it never blocks ENTER outright. -/
theorem market_stage_thin_never_blocks : market_stage_blocks_enter true 3 = false := by decide

/-- Crash blocks new ENTERs when the policy is enabled. -/
theorem market_stage_crash_blocks_enter : market_stage_blocks_enter true 4 = true := by decide

/-- Unknown stage never blocks ENTER (fail-open). -/
theorem market_stage_unknown_never_blocks : market_stage_blocks_enter true 0 = false := by decide

/-- Growth/reversal never block ENTER. -/
theorem market_stage_growth_never_blocks : market_stage_blocks_enter true 1 = false := by decide
theorem market_stage_reversal_never_blocks : market_stage_blocks_enter true 2 = false := by decide

/-- Disabled policy leaves the fee-floor multiplier at 1x for every stage. -/
theorem market_stage_fee_floor_disabled_unit :
    ∀ (stage_code mult_bps : Nat),
      market_stage_fee_floor_mult_bps false stage_code mult_bps = 10000 := by
  intro stage_code mult_bps
  rfl

/-- Disabled policy leaves the size multiplier at 1x for every stage. -/
theorem market_stage_size_disabled_unit :
    ∀ (stage_code mult_bps : Nat),
      market_stage_size_mult_bps false stage_code mult_bps = 10000 := by
  intro stage_code mult_bps
  rfl

/-- Thin uses the configured fee-floor multiplier (2x pin). -/
theorem market_stage_fee_floor_thin_mult :
    market_stage_fee_floor_mult_bps true 3 20000 = 20000 := by decide

/-- Thin fee-floor multiplier clamps below 1x up to 1x. -/
theorem market_stage_fee_floor_thin_clamps_min :
    market_stage_fee_floor_mult_bps true 3 100 = 10000 := by decide

/-- Thin fee-floor multiplier clamps above 10x down to 10x. -/
theorem market_stage_fee_floor_thin_clamps_max :
    market_stage_fee_floor_mult_bps true 3 999999 = 100000 := by decide

/-- Crash never applies a fee-floor multiplier (ENTER is blocked instead). -/
theorem market_stage_fee_floor_crash_unit :
    market_stage_fee_floor_mult_bps true 4 20000 = 10000 := by decide

/-- Thin uses the configured size multiplier (0.5x pin). -/
theorem market_stage_size_thin_mult :
    market_stage_size_mult_bps true 3 5000 = 5000 := by decide

/-- Thin size multiplier clamps below 0.05x up to 0.05x. -/
theorem market_stage_size_thin_clamps_min :
    market_stage_size_mult_bps true 3 1 = 500 := by decide

/-- Thin size multiplier clamps above 1x down to 1x (never increases size). -/
theorem market_stage_size_thin_clamps_max :
    market_stage_size_mult_bps true 3 20000 = 10000 := by decide

/-- Crash never applies a size multiplier (ENTER is blocked instead). -/
theorem market_stage_size_crash_unit :
    market_stage_size_mult_bps true 4 5000 = 10000 := by decide

/-! ## Config unit kernels (Issue #888 Phase 2) -/

/-- Scaling stddev by 100× and binStep by 1/100× preserves normalized price-bps
volatility exactly: a binStep=1 pool needs 100× the bin stddev of a
binStep=100 pool for the same price move. -/
theorem volatility_price_bps_milli_scale_invariant (s : Nat) :
    volatility_price_bps_milli (100 * s) 1 = volatility_price_bps_milli s 100 := by
  unfold volatility_price_bps_milli
  rw [Nat.mul_one, Nat.mul_comm s 100]

/-- The high-volatility verdict is bin-step invariant under that same
stddev/binStep rescaling (binStep 1 vs 100 equivalence). -/
theorem is_high_volatility_price_bps_binstep_equivalence (s threshold : Nat) :
    is_high_volatility_price_bps (100 * s) 1 threshold =
      is_high_volatility_price_bps s 100 threshold := by
  unfold is_high_volatility_price_bps
  rw [Nat.mul_one, Nat.mul_comm s 100]

/-- Raising the normalized stddev never turns a high-volatility verdict off. -/
theorem is_high_volatility_price_bps_monotone_stddev
    (s1 s2 b t : Nat) (h : s1 ≤ s2)
    (hi : is_high_volatility_price_bps s1 b t = true) :
    is_high_volatility_price_bps s2 b t = true := by
  unfold is_high_volatility_price_bps at *
  simp at hi ⊢
  exact Nat.le_trans hi (Nat.mul_le_mul_right b h)

/-- Raising the threshold never turns a high-volatility verdict on. -/
theorem is_high_volatility_price_bps_antitone_threshold
    (s b t1 t2 : Nat) (h : t1 ≤ t2)
    (hi : is_high_volatility_price_bps s b t2 = true) :
    is_high_volatility_price_bps s b t1 = true := by
  unfold is_high_volatility_price_bps at *
  simp at hi ⊢
  exact Nat.le_trans (Nat.mul_le_mul_right 1000 h) hi

theorem volatility_price_bps_milli_zero_pin :
    volatility_price_bps_milli 0 100 = 0 := by decide

theorem volatility_high_at_equality_pin :
    is_high_volatility_price_bps 50000 1 50 = true := by decide

theorem volatility_high_below_equality_pin :
    is_high_volatility_price_bps 49999 1 50 = false := by decide

/-- binStep=1 with 100-bin stddev and binStep=100 with 1-bin stddev both hit
the same 100 bps price move (100,000 milli-bps) and fire at 100 bps. -/
theorem volatility_high_binstep_1_vs_100_pin :
    is_high_volatility_price_bps 100000 1 100 = true ∧
      is_high_volatility_price_bps 1000 100 100 = true := by decide

theorem volatility_high_above_threshold_pin :
    is_high_volatility_price_bps 1000 100 101 = false := by decide

theorem volatility_high_zero_threshold_pin :
    is_high_volatility_price_bps 0 100 0 = true := by decide

theorem volatility_high_zero_stddev_positive_threshold_pin :
    is_high_volatility_price_bps 0 100 5 = false := by decide

/-- 0ms disables the window (0 effective cycles) for every cadence. -/
theorem effective_cycles_zero_duration (c : Nat) :
    effective_cycles_for_duration 0 c = 0 := by
  simp [effective_cycles_for_duration]

/-- Any positive duration enforces the shared 2-cycle anti-phantom floor. -/
theorem effective_cycles_at_least_two (d c : Nat) (hd : 0 < d) :
    2 ≤ effective_cycles_for_duration d c := by
  by_cases hd0 : d = 0
  · omega
  · simp [effective_cycles_for_duration, hd0]
    split
    · exact Nat.le_refl 2
    · exact Nat.le_max_left 2 (ceil_div d c)

theorem effective_cycles_default_pins :
    effective_cycles_for_duration 1_800_000 600_000 = 3 ∧
      effective_cycles_for_duration 6_000_000 600_000 = 10 ∧
      effective_cycles_for_duration 1_200_000 600_000 = 2 ∧
      effective_cycles_for_duration 1_200_000 60_000 = 20 ∧
      effective_cycles_for_duration 1_200_000 10_000 = 120 ∧
      effective_cycles_for_duration 1 600_000 = 2 := by decide

/-! ## Falling-knife -/

theorem falling_knife_recovery_floor_le_drop (drop hyst : Nat) :
    falling_knife_recovery_floor_bps drop hyst ≤ drop := by
  unfold falling_knife_recovery_floor_bps
  exact Nat.sub_le drop hyst

theorem falling_knife_recovery_floor_zero_hysteresis (drop : Nat) :
    falling_knife_recovery_floor_bps drop 0 = drop := by
  simp [falling_knife_recovery_floor_bps]

theorem falling_knife_fresh_trip_requires_unknown_drift
    (has_non_major change_known : Bool) (change_bps : Int) (drop : Nat) :
    falling_knife_fresh_trip true has_non_major change_known change_bps drop = false := by
  simp [falling_knife_fresh_trip]

theorem falling_knife_fresh_trip_requires_non_major
    (drift_known change_known : Bool) (change_bps : Int) (drop : Nat) :
    falling_knife_fresh_trip drift_known false change_known change_bps drop = false := by
  simp [falling_knife_fresh_trip]

theorem falling_knife_unknown_change_never_fresh
    (drift_known has_non_major : Bool) (change_bps : Int) (drop : Nat) :
    falling_knife_fresh_trip drift_known has_non_major false change_bps drop = false := by
  simp [falling_knife_fresh_trip]

theorem falling_knife_unknown_change_never_recovers
    (change_bps : Int) (drop hyst : Nat) :
    falling_knife_change_recovered false change_bps drop hyst = false := by
  simp [falling_knife_change_recovered]

theorem falling_knife_fresh_trip_monotone_change
    (change_bps change_bps' : Int) (drop : Nat)
    (hle : change_bps' ≤ change_bps)
    (h : falling_knife_fresh_trip false true true change_bps drop = true) :
    falling_knife_fresh_trip false true true change_bps' drop = true := by
  simp [falling_knife_fresh_trip] at h ⊢
  exact Int.lt_of_le_of_lt hle h

theorem falling_knife_change_recovered_iff
    (change_known : Bool) (change_bps : Int) (drop hyst : Nat) :
    falling_knife_change_recovered change_known change_bps drop hyst =
      (change_known && decide (change_bps > -((drop - hyst : Nat) : Int))) := by
  rfl

theorem falling_knife_zero_hysteresis_recovers_iff
    (change_bps : Int) (drop : Nat) :
    falling_knife_change_recovered true change_bps drop 0 =
      decide (-(drop : Int) < change_bps) := by
  unfold falling_knife_change_recovered falling_knife_recovery_floor_bps
  simp [Nat.sub_zero]

theorem falling_knife_zero_hysteresis_at_floor_neither
    (drop : Nat) :
    falling_knife_change_recovered true (-(drop : Int)) drop 0 = false ∧
      falling_knife_fresh_trip false true true (-(drop : Int)) drop = false := by
  constructor <;>
    simp [falling_knife_change_recovered, falling_knife_fresh_trip,
      falling_knife_recovery_floor_bps]

theorem falling_knife_hysteresis_boundary_blocks
    (drop hyst : Nat) :
    falling_knife_change_recovered true (-((drop - hyst : Nat) : Int)) drop hyst = false := by
  unfold falling_knife_change_recovered falling_knife_recovery_floor_bps
  have hnot : ¬ (-((drop - hyst : Nat) : Int)) > -((drop - hyst : Nat) : Int) := by omega
  simp [hnot]

theorem falling_knife_hysteresis_one_bp_above_recovers
    (drop hyst : Nat) :
    falling_knife_change_recovered true (-((drop - hyst : Nat) : Int) + 1) drop hyst = true := by
  unfold falling_knife_change_recovered falling_knife_recovery_floor_bps
  have hgt : (-((drop - hyst : Nat) : Int) + 1) > -((drop - hyst : Nat) : Int) := by omega
  simp [hgt]

theorem falling_knife_active_window_at_expiry (last cooldown : Nat) :
    falling_knife_active_window true last (last + cooldown) cooldown = false := by
  unfold falling_knife_active_window
  have h1 : decide (last + cooldown < last) = false := decide_eq_false (by omega)
  simp [h1]

theorem falling_knife_active_window_within_cooldown
    (last now cooldown : Nat) (h : now - last < cooldown) (hge : last ≤ now) :
    falling_knife_active_window true last now cooldown = true := by
  unfold falling_knife_active_window
  have h1 : decide (now < last) = false := decide_eq_false (by omega)
  have h2 : decide (now - last < cooldown) = true := decide_eq_true h
  simp [h1, h2]

theorem falling_knife_active_window_no_last_trip
    (last now cooldown : Nat) :
    falling_knife_active_window false last now cooldown = false := by
  rfl

theorem falling_knife_no_non_major_never_blocks
    (drift_known change_known : Bool) (change_bps : Int)
    (drop hyst : Nat) (has_last_trip : Bool) (last now cooldown : Nat) :
    falling_knife_mode false drift_known change_known change_bps drop hyst
      has_last_trip last now cooldown = 0 := by
  simp [falling_knife_mode]

theorem falling_knife_unknown_change_active_blocks
    (has_last_trip : Bool) (last now cooldown : Nat)
    (h_active : falling_knife_active_window has_last_trip last now cooldown = true) :
    falling_knife_mode true false false 0 2500 500 has_last_trip last now cooldown = 2 := by
  simp [falling_knife_mode, h_active, falling_knife_change_recovered]

theorem falling_knife_mode_pins :
    falling_knife_mode true false true (-2650) 2500 500 false 0 1000000000 1800000 = 1 ∧
      falling_knife_mode true false true (-2490) 2500 500 true 1000000000 1000600000 1800000 = 2 ∧
      falling_knife_mode true false true (-1950) 2500 500 true 1000000000 1000600000 1800000 = 0 ∧
      falling_knife_mode true false true (-2490) 2500 500 true 1000000000 1001800000 1800000 = 0 ∧
      falling_knife_mode true false true (-2650) 2500 500 true 1000000000 1001800000 1800000 = 1 := by decide

theorem falling_knife_recovered_pins :
    falling_knife_recovered true true 1000000000 1000600000 1800000 true (-1950) 2500 500 = true ∧
      falling_knife_recovered true true 1000000000 1000600000 1800000 true (-2000) 2500 500 = false ∧
      falling_knife_recovered true true 1000000000 1001800000 1800000 true (-1950) 2500 500 = false := by decide

theorem falling_knife_tripped_at_pins :
    falling_knife_tripped_at true false true (-2650) 2500 500 false 0 1000000000 1800000 = some 1000000000 ∧
      falling_knife_tripped_at true false true (-2490) 2500 500 true 1000000000 1000600000 1800000 = some 1000000000 ∧
      falling_knife_tripped_at true false true (-1950) 2500 500 true 1000000000 1000600000 1800000 = none := by decide

/-! ## Normal bidask -/

theorem normal_bidask_disabled_ineligible
    (is_major : Bool)
    (bin_step_milli dip_offset_pct_micros half_width_bins max_bins min_band_bins
      empty_margin_bins dip_offset_bins : Nat) :
    normal_bidask_eligible false is_major bin_step_milli dip_offset_pct_micros
      half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins = false := by
  simp [normal_bidask_eligible]

theorem normal_bidask_major_ineligible
    (enabled : Bool)
    (bin_step_milli dip_offset_pct_micros half_width_bins max_bins min_band_bins
      empty_margin_bins dip_offset_bins : Nat) :
    normal_bidask_eligible enabled true bin_step_milli dip_offset_pct_micros
      half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins = false := by
  simp [normal_bidask_eligible]

theorem normal_bidask_invalid_pins :
    normal_bidask_eligible true false 0 30000 20 70 60 1 3 = false ∧
      normal_bidask_eligible true false 100000 30000 0 70 60 1 3 = false ∧
      normal_bidask_eligible true false 100000 30000 20 1 60 1 3 = false ∧
      normal_bidask_eligible true false 100000 30000 20 70 0 1 3 = false ∧
      normal_bidask_eligible true false 100000 0 20 70 60 1 3 = true ∧
      normal_bidask_eligible true false 100000 1000000 20 70 60 1 3 = false ∧
      normal_bidask_eligible true false 100000 30000 20 70 60 0 3 = false ∧
      normal_bidask_eligible true false 100000 30000 20 70 60 1 0 = false ∧
      normal_bidask_eligible true false 100000 30000 20 70 60 1 3 = true := by decide

theorem normal_bidask_eligible_band_bounds
    (enabled is_major : Bool)
    (bin_step_milli dip_offset_pct_micros half_width_bins max_bins min_band_bins
      empty_margin_bins dip_offset_bins : Nat)
    (h : normal_bidask_eligible enabled is_major bin_step_milli dip_offset_pct_micros
      half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins = true) :
    normal_bidask_band_floor min_band_bins max_bins ≤
        normal_bidask_band_bins half_width_bins max_bins min_band_bins empty_margin_bins
          dip_offset_bins ∧
      normal_bidask_band_bins half_width_bins max_bins min_band_bins empty_margin_bins
          dip_offset_bins ≤ max_bins - 1 ∧
      1 ≤ normal_bidask_band_floor min_band_bins max_bins := by
  simp [normal_bidask_eligible] at h
  unfold normal_bidask_band_bins normal_bidask_band_floor
  have hfloor_le_max : min (max min_band_bins 1) (max_bins - 1) ≤ max_bins - 1 :=
    Nat.min_le_right _ _
  have hfloor_le_target :
      min (max min_band_bins 1) (max_bins - 1) ≤
        max ((2 * half_width_bins + 1) - empty_margin_bins - dip_offset_bins)
          (min (max min_band_bins 1) (max_bins - 1)) :=
    Nat.le_max_right _ _
  have hfloor_pos : 1 ≤ min (max min_band_bins 1) (max_bins - 1) :=
    Nat.le_min.mpr ⟨Nat.le_max_right _ _, by omega⟩
  exact
    ⟨Nat.le_min.mpr ⟨hfloor_le_target, hfloor_le_max⟩, Nat.min_le_right _ _, hfloor_pos⟩

theorem normal_bidask_upper_lt_active
    (enabled is_major : Bool)
    (bin_step_milli dip_offset_pct_micros half_width_bins max_bins min_band_bins
      empty_margin_bins dip_offset_bins : Nat)
    (active_bin_id : Int)
    (h : normal_bidask_eligible enabled is_major bin_step_milli dip_offset_pct_micros
      half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins = true) :
    normal_bidask_upper_bin active_bin_id empty_margin_bins dip_offset_bins < active_bin_id := by
  simp [normal_bidask_eligible] at h
  unfold normal_bidask_upper_bin
  have hem : (1 : Int) ≤ (empty_margin_bins : Int) := by omega
  have hdoff : (1 : Int) ≤ (dip_offset_bins : Int) := by omega
  omega

theorem normal_bidask_upper_le_active_sub_two
    (enabled is_major : Bool)
    (bin_step_milli dip_offset_pct_micros half_width_bins max_bins min_band_bins
      empty_margin_bins dip_offset_bins : Nat)
    (active_bin_id : Int)
    (h : normal_bidask_eligible enabled is_major bin_step_milli dip_offset_pct_micros
      half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins = true) :
    normal_bidask_upper_bin active_bin_id empty_margin_bins dip_offset_bins ≤
      active_bin_id - 2 := by
  simp [normal_bidask_eligible] at h
  unfold normal_bidask_upper_bin
  have hem : (1 : Int) ≤ (empty_margin_bins : Int) := by omega
  have hdoff : (1 : Int) ≤ (dip_offset_bins : Int) := by omega
  omega

theorem normal_bidask_lower_le_upper
    (enabled is_major : Bool)
    (bin_step_milli dip_offset_pct_micros half_width_bins max_bins min_band_bins
      empty_margin_bins dip_offset_bins : Nat)
    (active_bin_id : Int)
    (h : normal_bidask_eligible enabled is_major bin_step_milli dip_offset_pct_micros
      half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins = true) :
    normal_bidask_lower_bin active_bin_id half_width_bins max_bins min_band_bins
        empty_margin_bins dip_offset_bins ≤
      normal_bidask_upper_bin active_bin_id empty_margin_bins dip_offset_bins := by
  have hbounds := normal_bidask_eligible_band_bounds enabled is_major bin_step_milli
    dip_offset_pct_micros half_width_bins max_bins min_band_bins empty_margin_bins
    dip_offset_bins h
  have hb := hbounds.1
  have hfloor : 1 ≤ normal_bidask_band_floor min_band_bins max_bins := hbounds.2.2
  unfold normal_bidask_lower_bin
  have hb_int :
      (1 : Int) ≤
        (normal_bidask_band_bins half_width_bins max_bins min_band_bins empty_margin_bins
          dip_offset_bins : Int) := by
    omega
  omega

theorem normal_bidask_pins :
    normal_bidask_band_floor 60 70 = 60 ∧
      normal_bidask_band_bins 34 70 60 1 8 = 60 ∧
      normal_bidask_band_bins 20 70 60 1 3 = 60 ∧
      normal_bidask_band_bins 99 70 60 1 3 = 69 ∧
      normal_bidask_band_bins 20 2 60 1 3 = 1 ∧
      normal_bidask_band_bins 1 70 60 1 3 = 60 ∧
      normal_bidask_upper_bin 5000 1 8 = 4991 ∧
      normal_bidask_lower_bin 5000 34 70 60 1 8 = 4932 ∧
      normal_bidask_upper_bin (-450) 1 3 = -454 ∧
      normal_bidask_lower_bin (-450) 20 70 60 1 3 = -513 := by decide

/-! ### Normal-bidask filled-position time stop (`filled_timebox_exit`) -/

/-- Default-off inert: a `0` hold limit never exits, whatever the age and
    fill/recovery state. -/
theorem normal_bidask_filled_timebox_off_quiet
    (age_ms : Nat) (filled recovered_since_fill : Bool) :
    filled_timebox_exit age_ms 0 filled recovered_since_fill = false := by
  simp [filled_timebox_exit]

/-- An UNFILLED bid never exits through the filled stop; its lifecycle stays
    with the unfilled runaway/timebox keys. -/
theorem normal_bidask_filled_timebox_unfilled_quiet
    (age_ms max_hold_ms : Nat) (recovered_since_fill : Bool) :
    filled_timebox_exit age_ms max_hold_ms false recovered_since_fill = false := by
  simp [filled_timebox_exit]

/-- A bid that recovered into or above its entry band never exits through the
    filled stop, however old it is. -/
theorem normal_bidask_filled_timebox_recovered_quiet
    (age_ms max_hold_ms : Nat) (filled : Bool) :
    filled_timebox_exit age_ms max_hold_ms filled true = false := by
  cases filled <;> simp [filled_timebox_exit]

/-- Monotone in age: an older unrecovered filled bid never relaxes an armed
    EXIT back to HOLD. -/
theorem normal_bidask_filled_timebox_monotone_age
    (a b max_hold_ms : Nat) (filled recovered_since_fill : Bool)
    (hAge : a ≤ b)
    (hFire : filled_timebox_exit a max_hold_ms filled recovered_since_fill = true) :
    filled_timebox_exit b max_hold_ms filled recovered_since_fill = true := by
  by_cases hMax : 0 < max_hold_ms
  · by_cases hFilled : filled = true
    · by_cases hRecovered : recovered_since_fill = false
      · have hThreshold : max_hold_ms ≤ a := by
          have h := hFire
          simp [filled_timebox_exit, hMax, hFilled, hRecovered] at h
          exact h
        have hThresholdB : max_hold_ms ≤ b := Nat.le_trans hThreshold hAge
        simp [filled_timebox_exit, hMax, hFilled, hRecovered, hThresholdB]
      · simp [filled_timebox_exit, hMax, hFilled, hRecovered] at hFire
    · simp [filled_timebox_exit, hMax, hFilled] at hFire
  · simp [filled_timebox_exit, hMax] at hFire

/-- Exact boundary: age equal to the limit fires. -/
theorem normal_bidask_filled_timebox_exact_boundary_fires :
    filled_timebox_exit 21600000 21600000 true false = true := by decide

/-- One millisecond before the limit stays quiet. -/
theorem normal_bidask_filled_timebox_one_ms_early_quiet :
    filled_timebox_exit 21599999 21600000 true false = false := by decide

/-- Complete characterization: EXIT iff the stop is armed, the bid filled, it
    has not recovered, and the age reached the limit. -/
theorem normal_bidask_filled_timebox_fires_iff
    (age_ms max_hold_ms : Nat) (filled recovered_since_fill : Bool) :
    filled_timebox_exit age_ms max_hold_ms filled recovered_since_fill = true ↔
      0 < max_hold_ms ∧ filled = true ∧ recovered_since_fill = false ∧
        max_hold_ms ≤ age_ms := by
  unfold filled_timebox_exit
  cases filled <;> cases recovered_since_fill <;>
    simp [Bool.and_eq_true, decide_eq_true_eq] <;> omega

/-- Concrete pins mirroring the Blood/TS parity vectors. -/
theorem normal_bidask_filled_timebox_pins :
    filled_timebox_exit 0 0 true false = false ∧
      filled_timebox_exit 86400000 0 true false = false ∧
      filled_timebox_exit 86400000 21600000 false false = false ∧
      filled_timebox_exit 86400000 21600000 true true = false ∧
      filled_timebox_exit 86400000 21600000 true false = true ∧
      filled_timebox_exit 1 1 true false = true := by decide

/-! ## TA profit floor -/

theorem ta_min_net_pct_cents_monotone_deployed (d1 d2 b : Nat) (h : d1 ≤ d2) :
    ta_min_net_pct_cents d1 b ≤ ta_min_net_pct_cents d2 b := by
  unfold ta_min_net_pct_cents round_div
  exact Nat.div_le_div_right (Nat.add_le_add_right (Nat.mul_le_mul_right b h) 5000)

theorem ta_min_net_pct_cents_monotone_bps (d b1 b2 : Nat) (h : b1 ≤ b2) :
    ta_min_net_pct_cents d b1 ≤ ta_min_net_pct_cents d b2 := by
  unfold ta_min_net_pct_cents round_div
  exact Nat.div_le_div_right (Nat.add_le_add_right (Nat.mul_le_mul_left d h) 5000)

theorem ta_effective_min_net_cents_ge_usd_floor (d u b : Nat) :
    u ≤ ta_effective_min_net_cents d u b := by
  unfold ta_effective_min_net_cents
  exact Nat.le_max_left _ _

theorem ta_effective_min_net_cents_ge_pct_floor (d u b : Nat) :
    ta_min_net_pct_cents d b ≤ ta_effective_min_net_cents d u b := by
  unfold ta_effective_min_net_cents
  exact Nat.le_max_right _ _

theorem ta_effective_min_net_cents_zero_bps (d u : Nat) :
    ta_effective_min_net_cents d u 0 = u := by
  simp [ta_effective_min_net_cents, ta_min_net_pct_cents, round_div]

theorem ta_effective_min_net_cents_zero_deployed (u b : Nat) :
    ta_effective_min_net_cents 0 u b = u := by
  simp [ta_effective_min_net_cents, ta_min_net_pct_cents, round_div]

theorem ta_min_net_pct_cents_zero_bps (d : Nat) :
    ta_min_net_pct_cents d 0 = 0 := by
  simp [ta_min_net_pct_cents, round_div]

theorem ta_min_net_pct_cents_zero_deployed (b : Nat) :
    ta_min_net_pct_cents 0 b = 0 := by
  simp [ta_min_net_pct_cents, round_div]

theorem ta_effective_min_net_cents_monotone_deployed (d1 d2 u b : Nat) (h : d1 ≤ d2) :
    ta_effective_min_net_cents d1 u b ≤ ta_effective_min_net_cents d2 u b := by
  unfold ta_effective_min_net_cents
  rw [Nat.max_le]
  exact ⟨Nat.le_max_left _ _, Nat.le_trans (ta_min_net_pct_cents_monotone_deployed d1 d2 b h)
    (Nat.le_max_right _ _)⟩

theorem ta_effective_min_net_cents_monotone_bps (d u b1 b2 : Nat) (h : b1 ≤ b2) :
    ta_effective_min_net_cents d u b1 ≤ ta_effective_min_net_cents d u b2 := by
  unfold ta_effective_min_net_cents
  rw [Nat.max_le]
  exact ⟨Nat.le_max_left _ _, Nat.le_trans (ta_min_net_pct_cents_monotone_bps d b1 b2 h)
    (Nat.le_max_right _ _)⟩

theorem ta_pnl_gate_relative_unknown_false
    (net_neg : Bool) (net_mag d u b : Nat) :
    ta_pnl_gate_relative false net_neg net_mag d u b = false := by
  simp [ta_pnl_gate_relative]

theorem ta_pnl_gate_relative_negative_fails
    (known : Bool) (net_mag d u b : Nat) (hpos : 0 < net_mag) :
    ta_pnl_gate_relative known true net_mag d u b = false := by
  unfold ta_pnl_gate_relative
  have hd : decide (0 < net_mag) = true := decide_eq_true hpos
  simp [hd]

theorem ta_pnl_gate_relative_pins :
    ta_min_net_pct_cents 5000 100 = 50 ∧
      ta_min_net_pct_cents 100000 100 = 1000 ∧
      ta_min_net_pct_cents 50 100 = 1 ∧
      ta_min_net_pct_cents 49 100 = 0 ∧
      ta_min_net_pct_cents 12345 100 = 123 ∧
      ta_effective_min_net_cents 5000 0 100 = 50 ∧
      ta_effective_min_net_cents 5000 200 100 = 200 ∧
      ta_effective_min_net_cents 100000 200 100 = 1000 ∧
      ta_pnl_gate_relative true false 50 5000 0 100 = true ∧
      ta_pnl_gate_relative true false 49 5000 0 100 = false ∧
      ta_pnl_gate_relative true true 100 5000 0 100 = false ∧
      ta_pnl_gate_relative false false 100000 5000 0 100 = false ∧
      ta_pnl_gate_relative true false 0 49 0 100 = false ∧
      ta_pnl_gate_relative true false 1 49 0 100 = true ∧
      ta_pnl_gate_relative true false 123 12345 0 100 = false ∧
      ta_pnl_gate_relative true false 124 12345 0 100 = true := by decide

/-! ## W14 downtrend + micro-cap entry guard -/

theorem downtrend_guard_major_always_allowed
    (guard_enabled token_known floor_known : Bool)
    (token_mcap_micro min_mcap_micro : Int)
    (drawdown_known change24h_known change1h_known : Bool)
    (drawdown_bps change24h_bps change1h_bps : Int) :
    downtrend_and_mcap_guard_verdict true guard_enabled token_known token_mcap_micro
      floor_known min_mcap_micro drawdown_known drawdown_bps change24h_known change24h_bps
      change1h_known change1h_bps = downtrend_guard_allow := by
  simp [downtrend_and_mcap_guard_verdict]

theorem downtrend_guard_disabled_allows
    (drawdown_known change24h_known change1h_known : Bool)
    (drawdown_bps change24h_bps change1h_bps : Int) :
    downtrend_guard_verdict_bps false drawdown_known change24h_known change1h_known
      drawdown_bps change24h_bps change1h_bps = downtrend_guard_allow := by
  simp [downtrend_guard_verdict_bps]

theorem downtrend_guard_unknown_fails_open
    (guard_enabled : Bool) (change1h_bps : Int) :
    downtrend_guard_verdict_bps guard_enabled false false false 0 0 change1h_bps =
      downtrend_guard_allow := by
  cases guard_enabled <;> simp [downtrend_guard_verdict_bps]

theorem downtrend_guard_unknown_24h_never_macro
    (guard_enabled drawdown_known change1h_known : Bool)
    (drawdown_bps change1h_bps : Int) :
    downtrend_guard_verdict_bps guard_enabled drawdown_known false change1h_known
      drawdown_bps 0 change1h_bps ≠ downtrend_guard_macro_downtrend := by
  cases guard_enabled <;> simp [downtrend_guard_verdict_bps] <;> decide

theorem downtrend_guard_threshold_pins :
    downtrend_guard_verdict_bps true true true false 3500 (-1500) 0 = 2 ∧
      downtrend_guard_verdict_bps true true true false 3499 (-1500) 0 = 0 ∧
      downtrend_guard_verdict_bps true true true false 3500 (-1499) 0 = 0 ∧
      downtrend_guard_verdict_bps true true true false 4500 (-1800) 0 = 2 ∧
      downtrend_guard_verdict_bps true false true true 0 (-1000) 1200 = 3 ∧
      downtrend_guard_verdict_bps true false true true 0 (-999) 1200 = 0 ∧
      downtrend_guard_verdict_bps true false true true 0 (-1000) 1199 = 0 ∧
      downtrend_guard_verdict_bps true false true true 0 (-1500) 1200 = 3 ∧
      downtrend_guard_verdict_bps true true true true 4500 (-1800) 1600 = 2 ∧
      downtrend_guard_verdict_bps false true true true 4500 (-1800) 1600 = 0 := by decide

theorem mcap_floor_verdict_micro_unknown_fails_open
    (token_mcap_micro min_mcap_micro : Int) :
    mcap_floor_verdict_micro false token_mcap_micro true min_mcap_micro = 0 ∧
      mcap_floor_verdict_micro true token_mcap_micro false min_mcap_micro = 0 := by
  simp [mcap_floor_verdict_micro]

theorem mcap_floor_verdict_micro_token_nonpositive_fails_open
    (token_mcap_micro min_mcap_micro : Int) (ht : token_mcap_micro ≤ 0) :
    mcap_floor_verdict_micro true token_mcap_micro true min_mcap_micro = 0 := by
  unfold mcap_floor_verdict_micro
  by_cases hf : min_mcap_micro ≤ 0
  · simp [hf]
  · have ht' : token_mcap_micro ≤ 0 := ht
    simp [hf, ht']

theorem mcap_floor_verdict_micro_floor_nonpositive_fails_open
    (token_mcap_micro min_mcap_micro : Int) (hf : min_mcap_micro ≤ 0) :
    mcap_floor_verdict_micro true token_mcap_micro true min_mcap_micro = 0 := by
  unfold mcap_floor_verdict_micro
  simp [hf]

theorem mcap_floor_verdict_micro_antitone_token
    (t1 t2 f : Int)
    (ht1 : 0 < t1) (ht2 : 0 < t2) (hf : 0 < f)
    (hle : t1 ≤ t2) :
    mcap_floor_verdict_micro true t2 true f ≤ mcap_floor_verdict_micro true t1 true f := by
  unfold mcap_floor_verdict_micro
  have hf' : ¬ (f ≤ 0) := by omega
  have ht1' : ¬ (t1 ≤ 0) := by omega
  have ht2' : ¬ (t2 ≤ 0) := by omega
  simp [hf', ht1', ht2']
  by_cases h1 : t1 < f <;> by_cases h2 : t2 < f <;> simp [h1, h2] <;> omega

theorem mcap_floor_verdict_micro_monotone_floor
    (t f1 f2 : Int)
    (ht : 0 < t) (hf1 : 0 < f1) (hle : f1 ≤ f2) :
    mcap_floor_verdict_micro true t true f1 ≤ mcap_floor_verdict_micro true t true f2 := by
  unfold mcap_floor_verdict_micro
  have h1 : ¬ (f1 ≤ 0) := by omega
  have h2 : ¬ (f2 ≤ 0) := by omega
  have ht' : ¬ (t ≤ 0) := by omega
  simp [h1, h2, ht']
  by_cases hlow : t < f1
  · have hhigh : t < f2 := by omega
    simp [hlow, hhigh]
  · by_cases hhigh : t < f2 <;> simp [hlow, hhigh]

theorem mcap_floor_verdict_pins :
    mcap_floor_verdict_micro true 400000000000 true 1000000000000 = 1 ∧
      mcap_floor_verdict_micro true 1000000000000 true 1000000000000 = 0 ∧
      mcap_floor_verdict_micro true 1000000000001 true 1000000000000 = 0 ∧
      mcap_floor_verdict_micro true 0 true 1000000000000 = 0 ∧
      mcap_floor_verdict_micro true (-5) true 1000000000000 = 0 ∧
      mcap_floor_verdict_micro true 400000000000 true 0 = 0 ∧
      mcap_floor_verdict_micro true 400000000000 true (-1) = 0 ∧
      mcap_floor_verdict_micro false 400000000000 true 1000000000000 = 0 ∧
      mcap_floor_verdict_micro true 400000000000 false 1000000000000 = 0 := by decide

theorem downtrend_and_mcap_guard_pins :
    downtrend_and_mcap_guard_verdict true true true 1 true 10000000
      true 9000 true (-9000) true 9000 = 0 ∧
    downtrend_and_mcap_guard_verdict false true true 400000000000 true 1000000000000
      true 4500 true (-1800) true 1600 = 1 ∧
    downtrend_and_mcap_guard_verdict false true false 0 false 0
      true 4500 true (-1800) true 1600 = 2 ∧
    downtrend_and_mcap_guard_verdict false true false 0 false 0
      false 0 true (-1000) true 1200 = 3 ∧
    downtrend_and_mcap_guard_verdict false false false 0 false 0
      true 4500 true (-1800) true 1600 = 0 ∧
    downtrend_and_mcap_guard_verdict false false true 400000000000 true 1000000000000
      false 0 false 0 false 0 = 1 := by decide

/-! ## W14 tremor exit -/

theorem tremor_step_invalid_fails_closed
    (min_drops : Nat) (pnl_bps now_ms : Int) (window_ms : Nat)
    (drop_bps severe_drop_bps rearm_bps bounce_exit_bps rebreak_bps : Int)
    (prior : TremorState) :
    (tremor_step false min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
      rearm_bps bounce_exit_bps rebreak_bps prior).exit = false ∧
    (tremor_step false min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
      rearm_bps bounce_exit_bps rebreak_bps prior).reason = 0 ∧
    (tremor_step false min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
      rearm_bps bounce_exit_bps rebreak_bps prior).state = prior := by
  simp [tremor_step]

theorem tremor_step_min_drops_zero_never_exits
    (valid : Bool) (pnl_bps now_ms : Int) (window_ms : Nat)
    (drop_bps severe_drop_bps rearm_bps bounce_exit_bps rebreak_bps : Int)
    (prior : TremorState) :
    (tremor_step valid 0 pnl_bps now_ms window_ms drop_bps severe_drop_bps
      rearm_bps bounce_exit_bps rebreak_bps prior).exit = false ∧
    (tremor_step valid 0 pnl_bps now_ms window_ms drop_bps severe_drop_bps
      rearm_bps bounce_exit_bps rebreak_bps prior).state = prior := by
  simp [tremor_step]

theorem tremor_step_in_dip_no_double_count
    (valid : Bool) (min_drops : Nat)
    (pnl_bps now_ms : Int) (window_ms : Nat)
    (drop_bps severe_drop_bps rearm_bps bounce_exit_bps rebreak_bps : Int)
    (prior : TremorState)
    (hvalid : valid = true) (hmin : 0 < min_drops)
    (hdip : prior.inDip = true)
    (hdrop : drop_bps < rearm_bps)
    (hle : pnl_bps ≤ drop_bps) :
    (tremor_step valid min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
        rearm_bps bounce_exit_bps rebreak_bps prior).state.timestamps =
      (tremor_prune prior.timestamps prior.severeHitAt now_ms window_ms).1 ∧
    (tremor_step valid min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
        rearm_bps bounce_exit_bps rebreak_bps prior).tremorCount =
      (tremor_prune prior.timestamps prior.severeHitAt now_ms window_ms).1.length := by
  have hne : min_drops ≠ 0 := by omega
  have hlt : ¬ (rearm_bps ≤ pnl_bps) := by omega
  have hdec : decide (rearm_bps ≤ pnl_bps) = false := decide_eq_false hlt
  unfold tremor_step tremor_advance
  simp [hvalid, hne, hdip, hdec]

theorem tremor_step_severe_arms
    (valid : Bool) (min_drops : Nat)
    (pnl_bps now_ms : Int) (window_ms : Nat)
    (drop_bps severe_drop_bps rearm_bps bounce_exit_bps rebreak_bps : Int)
    (prior : TremorState)
    (hvalid : valid = true) (hmin : 0 < min_drops)
    (hsevere : pnl_bps ≤ severe_drop_bps) :
    (tremor_step valid min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
        rearm_bps bounce_exit_bps rebreak_bps prior).armed = true ∧
    (tremor_step valid min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
        rearm_bps bounce_exit_bps rebreak_bps prior).state.severeHitAt = some now_ms := by
  have hne : min_drops ≠ 0 := by omega
  have hsevere' : decide (pnl_bps ≤ severe_drop_bps) = true := decide_eq_true hsevere
  unfold tremor_step tremor_advance
  simp [hvalid, hne, hsevere']

theorem tremor_exit_reason_bounce
    (armed : Bool) (pnl_bps : Int) (tremor_count min_drops : Nat)
    (has_recovered : Bool) (drop_bps bounce_exit_bps rebreak_bps : Int)
    (harmed : armed = true) (hbounce : bounce_exit_bps ≤ pnl_bps) :
    tremor_exit_reason armed pnl_bps tremor_count min_drops has_recovered
      drop_bps bounce_exit_bps rebreak_bps = 1 := by
  unfold tremor_exit_reason
  have hdec : decide (bounce_exit_bps ≤ pnl_bps) = true := decide_eq_true hbounce
  simp [harmed, hdec]

theorem tremor_step_bounce_exit
    (valid : Bool) (min_drops : Nat)
    (pnl_bps now_ms : Int) (window_ms : Nat)
    (drop_bps severe_drop_bps rearm_bps bounce_exit_bps rebreak_bps : Int)
    (prior : TremorState)
    (hvalid : valid = true) (hmin : 0 < min_drops)
    (hbounce : bounce_exit_bps ≤ pnl_bps)
    (harmed : (tremor_step valid min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
        rearm_bps bounce_exit_bps rebreak_bps prior).armed = true) :
    (tremor_step valid min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
        rearm_bps bounce_exit_bps rebreak_bps prior).exit = true ∧
    (tremor_step valid min_drops pnl_bps now_ms window_ms drop_bps severe_drop_bps
        rearm_bps bounce_exit_bps rebreak_bps prior).reason = 1 := by
  have hne : min_drops ≠ 0 := by omega
  have hbad : (!valid || min_drops = 0) = false := by simp [hvalid, hne]
  unfold tremor_step at harmed ⊢
  simp only [hbad] at harmed ⊢
  have hreason := tremor_exit_reason_bounce
    (tremor_advance pnl_bps now_ms window_ms drop_bps severe_drop_bps rearm_bps min_drops
      prior).2.2.2 pnl_bps
    (tremor_advance pnl_bps now_ms window_ms drop_bps severe_drop_bps rearm_bps min_drops
      prior).2.1
    min_drops
    (tremor_advance pnl_bps now_ms window_ms drop_bps severe_drop_bps rearm_bps min_drops
      prior).1.hasRecoveredSinceArm
    drop_bps bounce_exit_bps rebreak_bps harmed hbounce
  rw [hreason]
  simp

theorem tremor_step_pins :
    (tremor_step true 2 (-750) 1000000000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).armed = true ∧
    (tremor_step true 2 (-750) 1000000000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).tremorCount = 1 ∧
    (tremor_step true 2 (-750) 1000000000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).exit = false ∧
    (tremor_step true 2 (-780) 1000180000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).tremorCount = 1 ∧
    (tremor_step true 2 (-200) 1001260000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).exit = true ∧
    (tremor_step true 2 (-200) 1001260000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).reason = 1 ∧
    (tremor_step true 2 (-251) 1000060000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).exit = false ∧
    (tremor_step true 2 (-250) 1000060000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).exit = true ∧
    (tremor_step true 2 (-600) 1000060000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).tremorCount = 1 ∧
    (tremor_step true 2 (-600) 1000060000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).armed = false ∧
    (tremor_step true 2 (-600) 1000240000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000, 1000120000], inDip := false, severeHitAt := none, hasRecoveredSinceArm := true }).exit = true ∧
    (tremor_step true 2 (-600) 1000240000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000, 1000120000], inDip := false, severeHitAt := none, hasRecoveredSinceArm := true }).reason = 2 ∧
    (tremor_step true 2 (-500) 1000240000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000, 1000120000], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).reason = 2 ∧
    (tremor_step true 2 (-600) 1002700001 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).tremorCount = 1 ∧
    (tremor_step true 2 (-200) 1002700001 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).exit = false := by decide

theorem tremor_step_window_prune_pins :
    (tremor_step true 2 (-300) 1002700000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := false, severeHitAt := none, hasRecoveredSinceArm := false }).tremorCount = 1 ∧
    (tremor_step true 2 (-300) 1002700000 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := none, hasRecoveredSinceArm := false }).state.inDip = false ∧
    (tremor_step true 2 (-200) 1002700001 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).state.severeHitAt = none ∧
    (tremor_step true 2 (-200) 1002700001 2700000 (-500) (-750) (-350) (-250) (-600)
      { timestamps := [1000000000], inDip := true, severeHitAt := some 1000000000, hasRecoveredSinceArm := false }).tremorCount = 0 := by decide

/-! ## W15 maker-unwind policy (loss-cap sovereignty, timeout, Ask geometry) -/

/-- EXIT sovereignty: a breached loss cap (explicit flag OR PnL at/below the
hard floor) always forces the taker exit with reason `loss-cap`, even inside an
active unwind window or with a malformed config/input. -/
theorem maker_unwind_loss_cap_forced (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : maker_unwind_loss_cap_triggered i c = true) :
    (evaluate_maker_unwind i c).action = maker_unwind_force ∧
      (evaluate_maker_unwind i c).reason = maker_unwind_reason_loss_cap := by
  simp [evaluate_maker_unwind, h, maker_unwind_force_verdict]

/-- A `none` safety verdict can only happen with the unwind enabled, a
non-quote X leg, a held Token X, and drift above the downtrend floor. -/
theorem maker_unwind_safety_none_implies (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (e : Option Int) (h : maker_unwind_safety_reason i c e = none) :
    c.enabled = true ∧ i.isQuoteStableOrSolX = false ∧ i.hasTokenX = true := by
  unfold maker_unwind_safety_reason at h
  split at h
  · unfold maker_unwind_safety_rest at h
    split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · simp at h
        · split at h
          · simp at h
          · simp_all
  · unfold maker_unwind_safety_rest at h
    split at h
    · simp at h
    · split at h
      · simp at h
      · split at h
        · simp at h
        · split at h
          · simp at h
          · simp_all

/-- Any place verdict requires the unwind enabled and a non-quote, non-empty
Token X leg. -/
theorem maker_unwind_place_requires_enabled (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : (evaluate_maker_unwind i c).action = maker_unwind_place) :
    c.enabled = true ∧ i.isQuoteStableOrSolX = false ∧ i.hasTokenX = true := by
  unfold evaluate_maker_unwind at h
  split at h
  · simp [maker_unwind_force_verdict] at h
    exact absurd h (by decide)
  · split at h
    · simp [maker_unwind_force_verdict] at h
      exact absurd h (by decide)
    · split at h
      · simp [maker_unwind_force_verdict] at h
        exact absurd h (by decide)
      · split at h
        · simp [maker_unwind_force_verdict] at h
          exact absurd h (by decide)
        · split at h
          · simp at h
            exact absurd h (by decide)
          · exact maker_unwind_safety_none_implies i c _ (by assumption)

/-- A disabled policy never places a maker unwind. -/
theorem maker_unwind_disabled_never_places (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : c.enabled = false) :
    (evaluate_maker_unwind i c).action ≠ maker_unwind_place := by
  intro hp
  have hreq := (maker_unwind_place_requires_enabled i c hp).1
  rw [h] at hreq
  exact absurd hreq (by decide)

/-- A quote/stable-or-SOL X leg never places a maker unwind. -/
theorem maker_unwind_quote_leg_never_places (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : i.isQuoteStableOrSolX = true) :
    (evaluate_maker_unwind i c).action ≠ maker_unwind_place := by
  intro hp
  have hreq := (maker_unwind_place_requires_enabled i c hp).2.1
  rw [h] at hreq
  exact absurd hreq (by decide)

/-- An empty Token X leg never places a maker unwind. -/
theorem maker_unwind_empty_x_never_places (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : i.hasTokenX = false) :
    (evaluate_maker_unwind i c).action ≠ maker_unwind_place := by
  intro hp
  have hreq := (maker_unwind_place_requires_enabled i c hp).2.2
  rw [h] at hreq
  exact absurd hreq (by decide)

/-- Timeout supremacy: an active window at/over `maxTimeoutMs` always forces the
taker exit with reason `timeout` (the loss cap still wins when both fire). -/
theorem maker_unwind_timeout_forced (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (started : Int) (hstarted : i.unwindStartedAtMs = some started)
    (hconfig : maker_unwind_config_valid c = true)
    (hinput : maker_unwind_input_valid i = true)
    (hloss : maker_unwind_loss_cap_triggered i c = false)
    (htimeout : (c.maxTimeoutMs : Int) ≤ i.nowMs - started) :
    (evaluate_maker_unwind i c).action = maker_unwind_force ∧
      (evaluate_maker_unwind i c).reason = maker_unwind_reason_timeout := by
  have helapsed : maker_unwind_elapsed_ms i = some (i.nowMs - started) := by
    simp [maker_unwind_elapsed_ms, hstarted]
  have hsafety : maker_unwind_safety_reason i c (maker_unwind_elapsed_ms i) =
      some maker_unwind_reason_timeout := by
    unfold maker_unwind_safety_reason
    rw [helapsed]
    simp [decide_eq_true htimeout]
  simp [evaluate_maker_unwind, hloss, hconfig, hinput, hsafety, maker_unwind_force_verdict]

-- ─── payload / geometry ────────────────────────────────────────────────────

/-- Placed Ask geometry is strictly above the active bin and never inverted. -/
theorem maker_unwind_placement_geometry (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : (maker_unwind_placement i c).action = maker_unwind_place) :
    i.activeBinId < (maker_unwind_placement i c).lowerBinId ∧
      (maker_unwind_placement i c).lowerBinId ≤ (maker_unwind_placement i c).upperBinId := by
  revert h
  unfold maker_unwind_placement
  split
  · intro hc
    simp [maker_unwind_force_verdict] at hc
    exact absurd hc (by decide)
  · split
    · intro hc
      simp [maker_unwind_force_verdict] at hc
      exact absurd hc (by decide)
    · try dsimp only
      split
      · intro hc
        simp [maker_unwind_force_verdict] at hc
        exact absurd hc (by decide)
      · try dsimp only
        split
        · intro hc
          simp [maker_unwind_force_verdict] at hc
          exact absurd hc (by decide)
        · try dsimp only
          split
          · intro hc
            simp [maker_unwind_force_verdict] at hc
            exact absurd hc (by decide)
          · try dsimp only
            intro _
            simp only [decide_eq_true_eq] at *
            omega

/-- Evaluate-level geometry law: a place verdict is strictly above the active
bin with `upperBinId >= lowerBinId`. -/
theorem maker_unwind_place_payload (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : (evaluate_maker_unwind i c).action = maker_unwind_place) :
    (evaluate_maker_unwind i c).action = maker_unwind_place ∧
      i.activeBinId < (evaluate_maker_unwind i c).lowerBinId ∧
      (evaluate_maker_unwind i c).lowerBinId ≤ (evaluate_maker_unwind i c).upperBinId := by
  revert h
  unfold evaluate_maker_unwind
  split
  · intro hc
    simp [maker_unwind_force_verdict] at hc
    exact absurd hc (by decide)
  · split
    · intro hc
      simp [maker_unwind_force_verdict] at hc
      exact absurd hc (by decide)
    · split
      · intro hc
        simp [maker_unwind_force_verdict] at hc
        exact absurd hc (by decide)
      · split
        · intro hc
          simp [maker_unwind_force_verdict] at hc
          exact absurd hc (by decide)
        · split
          · intro hc
            simp [maker_unwind_hold] at hc
            exact absurd hc (by decide)
          · intro hp
            exact ⟨hp, maker_unwind_placement_geometry i c hp⟩

/-- A non-positive notional has no gas-bps bound. -/
theorem maker_unwind_gas_zero_size (gas : Nat) :
    maker_unwind_gas_bps 0 gas = none := by simp [maker_unwind_gas_bps]

/-- A zero gas cost is exactly 0 bps of notional. -/
theorem maker_unwind_gas_zero_cost (size : Nat) (h : size ≠ 0) :
    maker_unwind_gas_bps size 0 = some 0 := by simp [maker_unwind_gas_bps, h]

/-- Conservative ceiling: the kernel gps never understates the exact
`gas * 10_000 / size` charge. -/
theorem maker_unwind_gas_never_understates (size gas : Nat) (hsize : 0 < size) :
    gas * 10_000 ≤ (maker_unwind_gas_bps size gas).getD 0 * size := by
  have hne : size ≠ 0 := by omega
  by_cases hgas : gas = 0
  · subst hgas; simp [maker_unwind_gas_bps, hne]
  · simp [maker_unwind_gas_bps, hne, hgas]
    have hpos : 0 < gas * 10_000 := by
      have : 0 < gas := by omega
      omega
    have hle : (gas * 10_000 + size - 1) / size ≤ (gas * 10_000 + size - 1) / size :=
      Nat.le_refl _
    have h := (Nat.div_le_iff_le_mul (k := size) (x := gas * 10_000 + size - 1)
      (y := (gas * 10_000 + size - 1) / size) hsize).mp hle
    omega

/-- ... and it is minimal: any integer `j` clearing the exact charge is at
least the kernel's ceiling. -/
theorem maker_unwind_gas_minimal (size gas j : Nat) (hsize : 0 < size)
    (hj : gas * 10_000 ≤ j * size) :
    (gas * 10_000 + size - 1) / size ≤ j := by
  have hlt : gas * 10_000 + size - 1 < (j + 1) * size := by
    rw [Nat.succ_mul]
    omega
  have h := (Nat.div_lt_iff_lt_mul (k := size) (x := gas * 10_000 + size - 1)
    (y := j + 1) hsize).mpr hlt
  omega

theorem maker_unwind_safety_none_elapsed_lt (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (e : Int) (hsafety : maker_unwind_safety_reason i c (some e) = none) :
    e < (c.maxTimeoutMs : Int) := by
  unfold maker_unwind_safety_reason at hsafety
  simp only at hsafety
  by_cases hge : (c.maxTimeoutMs : Int) ≤ e
  · rw [decide_eq_true hge] at hsafety
    simp at hsafety
  · omega

/-- Placed payload pins: the band, the timeout horizon and the non-negative
edge above the configured minimum save. -/
theorem maker_unwind_placement_payload (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : (maker_unwind_placement i c).action = maker_unwind_place) :
    (maker_unwind_placement i c).lowerBinId = i.activeBinId + (c.minOffsetBins : Int) ∧
      (maker_unwind_placement i c).upperBinId =
        i.activeBinId + (c.minOffsetBins : Int) + (c.widthBins : Int) - 1 ∧
      (maker_unwind_placement i c).timeoutAtMs = i.nowMs + (c.maxTimeoutMs : Int) ∧
      0 ≤ (maker_unwind_placement i c).expectedEdgeBps ∧
      (c.minExpectedSaveBps : Int) ≤ (maker_unwind_placement i c).expectedEdgeBps := by
  revert h
  unfold maker_unwind_placement
  split
  · intro hc
    simp [maker_unwind_force_verdict] at hc
    exact absurd hc (by decide)
  · split
    · intro hc
      simp [maker_unwind_force_verdict] at hc
      exact absurd hc (by decide)
    · try dsimp only
      split
      · intro hc
        simp [maker_unwind_force_verdict] at hc
        exact absurd hc (by decide)
      · try dsimp only
        split
        · intro hc
          simp [maker_unwind_force_verdict] at hc
          exact absurd hc (by decide)
        · try dsimp only
          split
          · intro hc
            simp [maker_unwind_force_verdict] at hc
            exact absurd hc (by decide)
          · intro _
            simp only [decide_eq_true_eq, Bool.or_eq_true, not_or, true_and] at *
            constructor <;> omega

/-- Economic-edge honesty: a negative expected edge never places. -/
theorem maker_unwind_placement_negative_edge_never_places (i : MakerUnwindInput)
    (c : MakerUnwindConfig) (h : (maker_unwind_placement i c).expectedEdgeBps < 0) :
    (maker_unwind_placement i c).action ≠ maker_unwind_place := by
  intro hp
  have hedge := (maker_unwind_placement_payload i c hp).2.2.2.1
  omega

/-- Evaluate-level economics law: a place verdict clears both the zero floor
and `minExpectedSaveBps`, and stamps `nowMs + maxTimeoutMs` as its deadline. -/
theorem maker_unwind_place_economics (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : (evaluate_maker_unwind i c).action = maker_unwind_place) :
    (evaluate_maker_unwind i c).timeoutAtMs = i.nowMs + (c.maxTimeoutMs : Int) ∧
      0 ≤ (evaluate_maker_unwind i c).expectedEdgeBps ∧
      (c.minExpectedSaveBps : Int) ≤ (evaluate_maker_unwind i c).expectedEdgeBps := by
  revert h
  unfold evaluate_maker_unwind
  split
  · intro hc
    simp [maker_unwind_force_verdict] at hc
    exact absurd hc (by decide)
  · split
    · intro hc
      simp [maker_unwind_force_verdict] at hc
      exact absurd hc (by decide)
    · split
      · intro hc
        simp [maker_unwind_force_verdict] at hc
        exact absurd hc (by decide)
      · split
        · intro hc
          simp [maker_unwind_force_verdict] at hc
          exact absurd hc (by decide)
        · split
          · intro hc
            simp [maker_unwind_hold] at hc
            exact absurd hc (by decide)
          · intro hp
            have := maker_unwind_placement_payload i c hp
            exact ⟨this.2.2.1, this.2.2.2.1, this.2.2.2.2⟩

theorem maker_unwind_placement_not_hold (i : MakerUnwindInput) (c : MakerUnwindConfig) :
    (maker_unwind_placement i c).action ≠ maker_unwind_hold := by
  unfold maker_unwind_placement
  split
  · try dsimp only
    decide
  · split
    · try dsimp only
      decide
    · try dsimp only
      split
      · try dsimp only
        decide
      · try dsimp only
        split
        · try dsimp only
          decide
        · try dsimp only
          split
          · try dsimp only
            decide
          · try dsimp only
            decide

theorem maker_unwind_placement_remaining_zero (i : MakerUnwindInput) (c : MakerUnwindConfig) :
    (maker_unwind_placement i c).remainingMs = 0 := by
  unfold maker_unwind_placement
  split
  · rfl
  · split
    · rfl
    · try dsimp only
      split
      · rfl
      · try dsimp only
        split
        · rfl
        · try dsimp only
          split
          · rfl
          · rfl

/-- A held window always has positive remaining time (the timeout check would
have fired otherwise). -/
theorem maker_unwind_hold_positive_remaining (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : (evaluate_maker_unwind i c).action = maker_unwind_hold) :
    0 < (evaluate_maker_unwind i c).remainingMs := by
  revert h
  unfold evaluate_maker_unwind
  split
  · intro hc
    simp [maker_unwind_force_verdict] at hc
    exact absurd hc (by decide)
  · split
    · intro hc
      simp [maker_unwind_force_verdict] at hc
      exact absurd hc (by decide)
    · split
      · intro hc
        simp [maker_unwind_force_verdict] at hc
        exact absurd hc (by decide)
      · split
        · intro hc
          simp [maker_unwind_force_verdict] at hc
          exact absurd hc (by decide)
        · split
          · rename_i e he
            intro _
            have hs : maker_unwind_safety_reason i c (some e) = none := by
              rw [← he]
              assumption
            have hlt := maker_unwind_safety_none_elapsed_lt i c e hs
            try dsimp only
            omega
          · intro hp
            exact absurd hp (maker_unwind_placement_not_hold i c)

/-- A negative `minExpectedSaveBps` is malformed config and forces
`invalid-input` (the signed floor is representable so it can be rejected). -/
theorem maker_unwind_negative_min_save_invalid (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (h : c.minExpectedSaveBps < 0) (hloss : maker_unwind_loss_cap_triggered i c = false) :
    (evaluate_maker_unwind i c).action = maker_unwind_force ∧
      (evaluate_maker_unwind i c).reason = maker_unwind_reason_invalid_input := by
  have hcfg : maker_unwind_config_valid c = false := by
    unfold maker_unwind_config_valid
    have hmin : decide (0 ≤ c.minExpectedSaveBps) = false := by
      apply decide_eq_false
      omega
    simp [hmin]
  simp [evaluate_maker_unwind, hloss, hcfg, maker_unwind_force_verdict]

theorem maker_unwind_zero_width_invalid (i : MakerUnwindInput)
    (c : MakerUnwindConfig) (h : c.widthBins = 0)
    (hloss : maker_unwind_loss_cap_triggered i c = false) :
    (evaluate_maker_unwind i c).action = maker_unwind_force ∧
      (evaluate_maker_unwind i c).reason = maker_unwind_reason_invalid_input := by
  have hcfg : maker_unwind_config_valid c = false := by
    unfold maker_unwind_config_valid
    simp [h]
  simp [evaluate_maker_unwind, hloss, hcfg, maker_unwind_force_verdict]

theorem maker_unwind_zero_offset_invalid (i : MakerUnwindInput)
    (c : MakerUnwindConfig) (h : c.minOffsetBins = 0)
    (hloss : maker_unwind_loss_cap_triggered i c = false) :
    (evaluate_maker_unwind i c).action = maker_unwind_force ∧
      (evaluate_maker_unwind i c).reason = maker_unwind_reason_invalid_input := by
  have hcfg : maker_unwind_config_valid c = false := by
    unfold maker_unwind_config_valid
    simp [h]
  simp [evaluate_maker_unwind, hloss, hcfg, maker_unwind_force_verdict]

theorem maker_unwind_zero_timeout_invalid (i : MakerUnwindInput)
    (c : MakerUnwindConfig) (h : c.maxTimeoutMs = 0)
    (hloss : maker_unwind_loss_cap_triggered i c = false) :
    (evaluate_maker_unwind i c).action = maker_unwind_force ∧
      (evaluate_maker_unwind i c).reason = maker_unwind_reason_invalid_input := by
  have hcfg : maker_unwind_config_valid c = false := by
    unfold maker_unwind_config_valid
    simp [h]
  simp [evaluate_maker_unwind, hloss, hcfg, maker_unwind_force_verdict]

theorem maker_unwind_inverted_clock_invalid (i : MakerUnwindInput) (c : MakerUnwindConfig)
    (started : Int) (hstarted : i.unwindStartedAtMs = some started)
    (hinv : i.nowMs < started) (hloss : maker_unwind_loss_cap_triggered i c = false) :
    (evaluate_maker_unwind i c).action = maker_unwind_force ∧
      (evaluate_maker_unwind i c).reason = maker_unwind_reason_invalid_input := by
  have hinput : maker_unwind_input_valid i = false := by
    unfold maker_unwind_input_valid
    have hclock : decide (started ≤ i.nowMs) = false := by
      rw [decide_eq_false_iff_not]
      omega
    simp [hstarted, hclock]
  have hcfg : maker_unwind_config_valid c = true ∨ maker_unwind_config_valid c = false := by
    cases maker_unwind_config_valid c <;> simp
  rcases hcfg with hc | hc
  · simp [evaluate_maker_unwind, hloss, hc, hinput, maker_unwind_force_verdict]
  · simp [evaluate_maker_unwind, hloss, hc, maker_unwind_force_verdict]

private def pinConfig : MakerUnwindConfig :=
  { enabled := true, widthBins := 6, minOffsetBins := 1, maxTimeoutMs := 1_800_000,
    maxLossBps := -500, minExpectedSaveBps := 30, maxDowntrendBps := -300 }

private def pinInput : MakerUnwindInput :=
  { oorCode := 0, activeBinId := 5_000, binStep := 100, hasTokenX := true,
    isQuoteStableOrSolX := false, positionSizeMicro := 20_000_000,
    unrealizedPnlBps := -100, recentDriftBps := -20, estimatedTakerImpactBps := 150,
    baseFeeRateBps := 100, relistGasCostMicro := 30_000, unwindStartedAtMs := none,
    nowMs := 1_000_000, lossCapBreached := false }

private def pinInputWindow : MakerUnwindInput :=
  { pinInput with unwindStartedAtMs := some 100_000 }

private def pinInputLossCap : MakerUnwindInput :=
  { pinInput with unrealizedPnlBps := -500, unwindStartedAtMs := some 100_000 }

private def pinInputTimeoutLossCap : MakerUnwindInput :=
  { pinInput with unrealizedPnlBps := -900, unwindStartedAtMs := some 100_000 }

private def pinConfigTimeout900 : MakerUnwindConfig := { pinConfig with maxTimeoutMs := 900_000 }
private def pinConfigTimeout901 : MakerUnwindConfig := { pinConfig with maxTimeoutMs := 900_001 }
private def pinConfigTimeout600 : MakerUnwindConfig := { pinConfig with maxTimeoutMs := 600_000 }

theorem maker_unwind_pins_place :
    (evaluate_maker_unwind pinInput pinConfig).action = maker_unwind_place ∧
      (evaluate_maker_unwind pinInput pinConfig).lowerBinId = 5_001 ∧
      (evaluate_maker_unwind pinInput pinConfig).upperBinId = 5_006 ∧
      (evaluate_maker_unwind pinInput pinConfig).expectedEdgeBps = 235 ∧
      (evaluate_maker_unwind pinInput pinConfig).timeoutAtMs = 2_800_000 ∧
      (evaluate_maker_unwind pinInput pinConfig).reason = maker_unwind_reason_none := by
  decide

theorem maker_unwind_pins_loss_cap_inside_window :
    (evaluate_maker_unwind pinInputLossCap pinConfig).reason = maker_unwind_reason_loss_cap := by
  decide

theorem maker_unwind_pins_loss_cap_precedes_timeout :
    (evaluate_maker_unwind pinInputTimeoutLossCap pinConfigTimeout600).reason =
      maker_unwind_reason_loss_cap := by
  decide

theorem maker_unwind_pins_timeout_at_threshold :
    (evaluate_maker_unwind pinInputWindow pinConfigTimeout900).reason =
      maker_unwind_reason_timeout := by
  decide

theorem maker_unwind_pins_timeout_one_ms_earlier_holds :
    (evaluate_maker_unwind pinInputWindow pinConfigTimeout901).action = maker_unwind_hold ∧
      (evaluate_maker_unwind pinInputWindow pinConfigTimeout901).remainingMs = 1 := by
  decide

theorem maker_unwind_pins_quote_leg :
    (evaluate_maker_unwind ({ pinInput with isQuoteStableOrSolX := true }) pinConfig).reason =
      maker_unwind_reason_quote_leg_x := by
  decide

theorem maker_unwind_pins_no_token_x :
    (evaluate_maker_unwind ({ pinInput with hasTokenX := false }) pinConfig).reason =
      maker_unwind_reason_no_token_x := by
  decide

theorem maker_unwind_pins_downtrend_break :
    (evaluate_maker_unwind ({ pinInput with recentDriftBps := -300 }) pinConfig).reason =
      maker_unwind_reason_downtrend_break := by
  decide

theorem maker_unwind_pins_oor_not_below :
    (evaluate_maker_unwind ({ pinInput with oorCode := 1 }) pinConfig).reason =
      maker_unwind_reason_not_oor_below := by
  decide

theorem maker_unwind_pins_edge_below_floor :
    (evaluate_maker_unwind pinInput ({ pinConfig with minExpectedSaveBps := 300 })).reason =
      maker_unwind_reason_unprofitable_vs_gas := by
  decide

theorem maker_unwind_pins_disabled :
    (evaluate_maker_unwind pinInput ({ pinConfig with enabled := false })).reason =
      maker_unwind_reason_disabled := by
  decide

theorem maker_unwind_pins_zero_size_invalid :
    (evaluate_maker_unwind ({ pinInput with positionSizeMicro := 0 }) pinConfig).reason =
      maker_unwind_reason_invalid_input := by
  decide

theorem maker_unwind_pins_inverted_clock_invalid :
    (evaluate_maker_unwind ({ pinInput with unwindStartedAtMs := some 1_100_000 }) pinConfig).reason =
      maker_unwind_reason_invalid_input := by
  decide

theorem maker_unwind_pins_negative_min_save_invalid :
    (evaluate_maker_unwind pinInput ({ pinConfig with minExpectedSaveBps := -1 })).reason =
      maker_unwind_reason_invalid_input := by
  decide

theorem maker_unwind_gas_pins :
    maker_unwind_gas_bps 0 5_000 = none ∧
      maker_unwind_gas_bps 1_000_000 0 = some 0 ∧
      maker_unwind_gas_bps 20_000_000 30_000 = some 15 ∧
      maker_unwind_gas_bps 10_000 1 = some 1 ∧
      maker_unwind_gas_bps 3 1 = some 3_334 ∧
      maker_unwind_gas_bps 3 2 = some 6_667 := by
  decide

/-! ## W16 companion command guard (fail-closed chat authorization) -/

/-- An unallowlisted chat is denied every command, including reads, whatever
the mutation opt-in, key class, confirmation or clock says. -/
theorem companion_guard_unallowlisted_always_denied
    (command_code : Nat) (mutations_enabled sensitive_key confirmed : Bool)
    (now_ms expires_at_ms ttl_ms : Int) :
    companion_cmd_guard false command_code mutations_enabled sensitive_key confirmed
      now_ms expires_at_ms ttl_ms = companion_guard_unallowlisted_chat := by
  simp [companion_cmd_guard]

/-- An allowlisted read command is always allowed, whatever the mutation
opt-in, key class, confirmation or clock says. -/
theorem companion_guard_read_always_allowed
    (command_code : Nat) (hread : companion_is_read_command command_code = true)
    (mutations_enabled sensitive_key confirmed : Bool)
    (now_ms expires_at_ms ttl_ms : Int) :
    companion_cmd_guard true command_code mutations_enabled sensitive_key confirmed
      now_ms expires_at_ms ttl_ms = companion_guard_allowed_read := by
  simp [companion_cmd_guard, hread]

/-- The read-only default denies every mutation command, sensitive or not,
confirmed or not. -/
theorem companion_guard_mutations_disabled_denies_all_mutations
    (command_code : Nat) (hread : companion_is_read_command command_code = false)
    (hmutation : companion_is_mutation_command command_code = true)
    (sensitive_key confirmed : Bool) (now_ms expires_at_ms ttl_ms : Int) :
    companion_cmd_guard true command_code false sensitive_key confirmed
      now_ms expires_at_ms ttl_ms = companion_guard_mutations_disabled := by
  simp [companion_cmd_guard, hread, hmutation]

/-- A blocked/sensitive `config-set` key is denied even when the chat is
allowlisted and mutations are enabled (with any confirmation or clock). -/
theorem companion_guard_sensitive_key_always_blocked
    (mutations_enabled : Bool) (hm : mutations_enabled = true)
    (confirmed : Bool) (now_ms expires_at_ms ttl_ms : Int) :
    companion_cmd_guard true 15 mutations_enabled true confirmed now_ms expires_at_ms ttl_ms =
      companion_guard_sensitive_key_blocked := by
  simp [companion_cmd_guard, companion_is_read_command, companion_is_mutation_command,
    companion_is_config_set, hm]

/-- An unconfirmed `config-set` on a safe key is allowed once mutations are
enabled (the key-class block is the only extra gate for non-approval mutations). -/
theorem companion_guard_safe_config_set_allowed
    (now_ms expires_at_ms ttl_ms : Int) :
    companion_cmd_guard true 15 true false false now_ms expires_at_ms ttl_ms =
      companion_guard_allowed_mutation := by
  simp [companion_cmd_guard, companion_is_read_command, companion_is_mutation_command,
    companion_is_config_set, companion_is_approval_command]

/-- An expired confirmation is a hard deny for approve/reject/close, even when
the operator marked the attempt confirmed. -/
theorem companion_guard_expired_approval_denied
    (command_code : Nat) (happroval : companion_is_approval_command command_code = true)
    (mutations_enabled : Bool) (hm : mutations_enabled = true)
    (sensitive_key confirmed : Bool) (now_ms expires_at_ms ttl_ms : Int)
    (hexpired : companion_confirmation_expired now_ms expires_at_ms ttl_ms = true) :
    companion_cmd_guard true command_code mutations_enabled sensitive_key confirmed
      now_ms expires_at_ms ttl_ms = companion_guard_confirmation_expired := by
  simp [companion_is_approval_command] at happroval
  rcases happroval with (rfl | rfl) | rfl <;>
    simp [companion_cmd_guard, companion_is_read_command, companion_is_mutation_command,
      companion_is_config_set, companion_is_approval_command, hm, hexpired]

/-- An unconfirmed approve/reject/close NEVER returns `allowed-mutation`: the
answer is either a confirmation prompt or an expiry deny. -/
theorem companion_guard_unconfirmed_approval_never_allowed_mutation
    (command_code : Nat) (happroval : companion_is_approval_command command_code = true)
    (mutations_enabled sensitive_key : Bool) (hm : mutations_enabled = true)
    (now_ms expires_at_ms ttl_ms : Int) :
    companion_cmd_guard true command_code mutations_enabled sensitive_key false
      now_ms expires_at_ms ttl_ms ≠ companion_guard_allowed_mutation := by
  simp [companion_is_approval_command] at happroval
  rcases happroval with (rfl | rfl) | rfl <;>
    unfold companion_cmd_guard <;>
    simp [companion_is_read_command, companion_is_mutation_command,
      companion_is_config_set, companion_is_approval_command, hm] <;>
    split <;> decide

/-- A confirmed, fresh approval command IS allowed once mutations are enabled
and the key gate does not apply. -/
theorem companion_guard_confirmed_fresh_approval_allowed
    (command_code : Nat) (happroval : companion_is_approval_command command_code = true)
    (mutations_enabled : Bool) (hm : mutations_enabled = true)
    (now_ms expires_at_ms ttl_ms : Int)
    (hfresh : companion_confirmation_expired now_ms expires_at_ms ttl_ms = false) :
    companion_cmd_guard true command_code mutations_enabled false true
      now_ms expires_at_ms ttl_ms = companion_guard_allowed_mutation := by
  simp [companion_is_approval_command] at happroval
  rcases happroval with (rfl | rfl) | rfl <;>
    simp [companion_cmd_guard, companion_is_read_command, companion_is_mutation_command,
      companion_is_config_set, companion_is_approval_command, hm, hfresh]

/-- Concrete pins: every verdict code, unallowlisted precedence over an unknown
command, read precedence over the mutation opt-in, and the expiry boundaries
(`now == deadline` still fresh, one millisecond past expired, `ttl <= 0` expired). -/
theorem companion_guard_pins :
    companion_cmd_guard true 1 false false false 0 0 0 = companion_guard_allowed_read ∧
    companion_cmd_guard true 9 true false false 0 0 0 = companion_guard_allowed_mutation ∧
    companion_cmd_guard true 10 true false false 1_000 1_100 100 =
      companion_guard_confirmation_required ∧
    companion_cmd_guard false 1 false false false 0 0 0 =
      companion_guard_unallowlisted_chat ∧
    companion_cmd_guard true 9 false false false 0 0 0 =
      companion_guard_mutations_disabled ∧
    companion_cmd_guard true 15 true true true 0 0 0 =
      companion_guard_sensitive_key_blocked ∧
    companion_cmd_guard true 12 true false true 1_101 1_100 100 =
      companion_guard_confirmation_expired ∧
    companion_cmd_guard true 0 false false false 0 0 0 = companion_guard_unknown_command ∧
    companion_cmd_guard false 0 false false false 0 0 0 =
      companion_guard_unallowlisted_chat ∧
    companion_cmd_guard true 3 false false false 0 0 0 = companion_guard_allowed_read ∧
    companion_cmd_guard true 10 true false true 1_100 1_100 100 =
      companion_guard_allowed_mutation ∧
    companion_cmd_guard true 10 true false true 1_101 1_100 100 =
      companion_guard_confirmation_expired ∧
    companion_cmd_guard true 10 true false true 1_000 1_100 0 =
      companion_guard_confirmation_expired ∧
    companion_cmd_guard true 11 true false true 1_000 1_100 1 =
      companion_guard_allowed_mutation ∧
    companion_cmd_guard true 12 true false false 1_000 1_100 100 =
      companion_guard_confirmation_required ∧
    companion_cmd_guard true 15 true false false 0 0 0 = companion_guard_allowed_mutation := by
  decide

/-- Robinhood descriptor guard pins: only the two deployed networks with the
expected chain id and 18/18 decimals pass; unknown networks, wrong chain ids
and wrong decimals are rejected. Negative control: removing any fail-closed
check flips one of these pins. -/
theorem robinhood_descriptor_ok_pins :
    robinhood_chain_id_ok 4663 = true ∧
    robinhood_chain_id_ok 46630 = true ∧
    robinhood_chain_id_ok 1 = false ∧
    robinhood_descriptor_ok 0 4663 18 18 = true ∧
    robinhood_descriptor_ok 1 46630 18 18 = true ∧
    robinhood_descriptor_ok 2 4663 18 18 = false ∧
    robinhood_descriptor_ok 2 46630 18 18 = false ∧
    robinhood_descriptor_ok 0 46630 18 18 = false ∧
    robinhood_descriptor_ok 0 4663 6 18 = false ∧
    robinhood_descriptor_ok 0 4663 18 6 = false := by
  decide

/-- Robinhood transfer-restriction pins: the permissive token passes, and
each restriction (plus unknown-token and unlisted-whitelist cases) fails
closed. Negative control: removing any guard lets its pinned false row pass. -/
theorem robinhood_transfer_restriction_pins :
    robinhood_transfer_restriction_allows true false false false false false false false = true ∧
    robinhood_transfer_restriction_allows false false false false false false false false = false ∧
    robinhood_transfer_restriction_allows true true false false false false false false = false ∧
    robinhood_transfer_restriction_allows true false true false false false false false = false ∧
    robinhood_transfer_restriction_allows true false false true false false false false = false ∧
    robinhood_transfer_restriction_allows true false false false true false false false = false ∧
    robinhood_transfer_restriction_allows true false false false true true false false = true ∧
    robinhood_transfer_restriction_allows true false false false false true true false = false ∧
    robinhood_transfer_restriction_allows true false false false false true false true = false := by
  decide

/-! ## Small decision predicates (small-predicates family) -/

theorem small_predicates_pins :
    max_position_age_breached false 604800000 604800000 = true ∧
    max_position_age_breached false 604799999 604800000 = false ∧
    max_position_age_breached true 604800000 604800000 = false ∧
    max_position_age_breached false 604800000 0 = false ∧
    fee_starved 259200000 0 0 259200000 1000000 = true ∧
    fee_starved 259199999 0 0 259200000 1000000 = false ∧
    fee_starved 259200000 1000000 0 259200000 1000000 = false ∧
    fee_starved 259200000 400000 599999 259200000 1000000 = true ∧
    fee_starved 259200000 400000 600000 259200000 1000000 = false ∧
    single_sided_oor_above_shape true true 5000 4998 = true ∧
    single_sided_oor_above_shape true true 4998 4998 = false ∧
    single_sided_oor_above_shape false true 5000 4998 = false ∧
    single_sided_oor_above_exit true true true 5000 4998 1000000 1600000 1 = true ∧
    single_sided_oor_above_exit true true true 5000 4998 1300000 1600000 1 = true ∧
    single_sided_oor_above_exit true true true 5000 4998 1300001 1600000 1 = false ∧
    single_sided_oor_above_exit true true false 5000 4998 1000000 1600000 1 = false ∧
    per_token_cap_allows 1 [11, 1] [11] [1] = false ∧
    per_token_cap_allows 2 [11, 1] [11] [1] = true ∧
    per_token_cap_allows 0 [11, 1] [11] [1] = true ∧
    per_token_cap_blocked_id 1 [11, 11, 1] [11] [1] = 11 ∧
    per_token_cap_blocked_id 1 [0, 0] [11] [1] = 0 ∧
    utc_session_window_contains 11820000 0 8 = true ∧
    utc_session_window_contains 28800000 0 8 = false ∧
    utc_session_window_contains 82800000 22 6 = true ∧
    utc_session_window_contains 50400000 22 6 = false ∧
    utc_session_window_contains 0 4 4 = false ∧
    consec_loss_trip 3 0 0 [
      ⟨true, true, 2000000, 0, 3000⟩,
      ⟨true, true, 2000000, 0, 2000⟩,
      ⟨true, true, 2000000, 0, 1000⟩
    ] = true ∧
    consec_loss_streak 0 0 [
      ⟨true, true, 2000000, 0, 0⟩,
      ⟨false, false, 0, 0, 0⟩,
      ⟨true, true, 2000000, 0, 0⟩
    ] = 2 ∧
    consec_loss_trip 2 500000 10000 [
      ⟨true, true, 40000, 40000000, 0⟩,
      ⟨true, true, 30000, 40000000, 0⟩
    ] = false ∧
    consec_loss_trip 1 500000 10000 [
      ⟨true, true, 250000, 20000000, 0⟩
    ] = true := by
  decide

theorem small_predicates_consec_non_loss_resets (rest : List ConsecObservation) :
    consec_loss_streak 0 0 (⟨true, false, 0, 0, 0⟩ :: rest) = 0 := by
  simp [consec_loss_streak]

theorem small_predicates_consec_unknown_skips (rest : List ConsecObservation) :
    consec_loss_streak 0 0 (⟨false, false, 0, 0, 0⟩ :: rest) =
      consec_loss_streak 0 0 rest := by
  simp [consec_loss_streak]

theorem small_predicates_consec_zero_max_quiet (obs : List ConsecObservation) :
    consec_loss_trip 0 0 0 obs = false := by
  simp [consec_loss_trip]

theorem small_predicates_guard_pins :
    risk_reward_blocked 1000000 50000000 100000 500000 = true ∧
    risk_reward_blocked 2500000 50000000 100000 500000 = false ∧
    risk_reward_blocked (-3000000) 50000000 100000 0 = false ∧
    risk_reward_stop_risk_micro 50000000 100000 500000 = 5000000 ∧
    risk_reward_required_net_micro 50000000 100000 500000 = 2500000 ∧
    severe_loss_cap_breach 150000000 100000000 = true ∧
    severe_loss_cap_breach 149999998 100000000 = false ∧
    severe_loss_cap_breach 149999999 100000000 = true ∧
    severe_loss_cap_breach 500000000 0 = false ∧
    (confirm_loss_cap true false 2 0 false 0 0 61000).fire = false ∧
    (confirm_loss_cap true false 2 0 false 0 0 61000).streak = 1 ∧
    (confirm_loss_cap true false 2 1 true 0 61000 61000).fire = true ∧
    (confirm_loss_cap true false 2 1 true 0 30000 61000).streak = 1 ∧
    (confirm_loss_cap false false 2 1 true 0 30000 61000).next_known = false ∧
    watchdog_cache_bypass 0 false true 50000000 100000000 = true ∧
    watchdog_cache_bypass 0 false true 49999998 100000000 = false ∧
    watchdog_cache_bypass 1 false true 0 100000000 = true ∧
    quote_impact_base_cap_bps 100 100 = 100 ∧
    quote_impact_cap_bps 100 100 300 500 = 300 ∧
    quote_impact_cap_bps 100 100 600 500 = 500 ∧
    quote_impact_cap_bps 100 100 50 500 = 100 ∧
    quote_impact_exceeds 101 100 = true ∧
    quote_impact_exceeds 100 100 = false := by
  decide

theorem small_predicates_confirm_healthy_clears (required prior_streak : Nat)
    (prior_known : Bool) (prior_last now min_interval : Int) :
    (confirm_loss_cap false false required prior_streak prior_known prior_last now min_interval).streak = 0 := by
  simp [confirm_loss_cap]

/-! ## Route intermediate spend authorization (cumulative) -/

/-- A missing/zero quote budget always rejects — the host projects an absent
budget to 0, so no intermediate hop is ever authorized without a quoted amount. -/
theorem intermediate_spend_zero_budget_rejects : ∀ (spent amount : Nat),
    (intermediate_spend_allowed (0) (spent) (amount)) = false := by
  intro spent amount
  simp [intermediate_spend_allowed]

/-- A cumulative spend above the quoted budget always rejects (the negative
control that the budget term is load-bearing, not decoration). -/
theorem intermediate_spend_over_budget_rejects : ∀ (budget spent amount : Nat),
    budget < spent + amount →
      (intermediate_spend_allowed (budget) (spent) (amount)) = false := by
  intro budget spent amount h
  unfold intermediate_spend_allowed
  have hle : ¬ (spent + amount ≤ budget) := by omega
  simp [decide_eq_false_iff_not.mpr hle]

/-- A positive budget within the cumulative bound accepts and preserves the
monotone spend chain `spent ≤ spent + amount ≤ budget`. -/
theorem intermediate_spend_within_budget_accepts_and_is_monotone :
    ∀ (budget spent amount : Nat), 0 < budget → spent + amount ≤ budget →
      (intermediate_spend_allowed (budget) (spent) (amount) = true ∧
        spent ≤ spent + amount ∧ spent + amount ≤ budget) := by
  intro budget spent amount hpos hle
  refine ⟨?_, ?_, ?_⟩
  · unfold intermediate_spend_allowed
    simp [hpos, hle]
  · omega
  · exact hle

/-- The fail-closed budget floor is load-bearing: the floor-less twin accepts a
zero-budget zero-amount hop, so a kernel that dropped `0 < budget` would let an
unquoted intermediate mint spend. -/
private def intermediate_spend_no_budget_floor (budget spent amount : Nat) : Bool :=
  decide (spent + amount ≤ budget)

theorem intermediate_spend_no_budget_floor_accepts_zero_budget :
    intermediate_spend_no_budget_floor (0) (0) (0) = true := by decide

/-- Concrete cumulative boundary pin: a spend exactly at the quoted budget is
allowed, one atomic unit above is rejected. -/
theorem intermediate_spend_cumulative_boundary :
    (intermediate_spend_allowed (2000) (500) (1500) = true ∧
      intermediate_spend_allowed (2000) (500) (1501) = false) := by decide

/-! ## Quantized decision-core guards (`decide-guards` family) -/

theorem hold_bias_exact_90pct :
    hold_bias_in_range_non_underwater true false true 900 1000 = true := by decide

theorem hold_bias_below_90pct :
    hold_bias_in_range_non_underwater true false true 899 1000 = false := by decide

theorem hold_bias_out_of_range :
    hold_bias_in_range_non_underwater true true true 1000 1000 = false := by decide

theorem yield_regression_code_fire :
    yield_regression_code true false true false false true 18300 50000 500000 900 1000 = 1 := by decide

theorem yield_regression_code_suppressed :
    yield_regression_code true false true true false true 18300 50000 500000 1000 1000 = 2 := by decide

theorem yield_regression_code_hold_at_threshold :
    yield_regression_code true false true false false true 25000 50000 500000 900 1000 = 0 := by decide

theorem trailing_confirm_requires_cycles :
    trailing_confirm_fires false true 1 2 = false := by decide

theorem trailing_confirm_confirmed :
    trailing_confirm_fires false true 2 2 = true := by decide

theorem hot_window_halt_wins :
    hot_window_exit_code true true true true true 90000 60000 = 1 := by decide

theorem hot_window_timebox_at_limit :
    hot_window_exit_code true false false true true 60000 60000 = 3 := by decide

theorem loss_cap_exact_floor :
    loss_cap_breached true 1000000000 650000000 0 0 3500 = true := by decide

theorem loss_cap_better_than_floor :
    loss_cap_breached true 1000000000 650000001 0 0 3500 = false := by decide

theorem il_dominance_exceeds :
    il_dominance_fires true true true 1000000000 850000000 50000000 2000000 5000000 = true := by decide

theorem il_dominance_equals_factor :
    il_dominance_fires true true true 1000000000 850000000 75000000 2000000 5000000 = false := by decide

theorem exit_ladder_loss_cap_first :
    exit_ladder_code true true true true true true true true = 1 := by decide

theorem exit_ladder_trailing_last :
    exit_ladder_code false false false false false false false true = 8 := by decide

theorem exit_ladder_confidence_fee_il :
    exit_ladder_confidence_ppm 6 = 750000 := by decide

theorem pre_candidate_ta_first :
    pre_candidate_reject_code true true true = 1 := by decide

theorem pre_candidate_fee_il_last :
    pre_candidate_reject_code false false true = 3 := by decide
/-! ## Scoring / calibration / models golden integer kernels

Concrete boundary pins mirrored by `native/blood/scoring_kernels.blood` and
its fixture table (`native/blood/fixtures/scoring-cases.json`). -/

/-- LP neutral band is inclusive: pnl exactly at `deposits × 1e-4` is neutral,
one pico-unit above is a win (or a loss when negative). -/
theorem lp_win_class_band_boundary :
    (lp_win_class (false) (1000000001) (10000000000000) = 0 ∧
      lp_win_class (false) (1000000000) (10000000000000) = 1 ∧
      lp_win_class (true) (1000000001) (10000000000000) = 2 ∧
      lp_win_class (true) (1000000000) (10000000000000) = 1) := by decide

theorem lp_weighted_centi_edges :
    (lp_weighted_centi (0) (0) (0) (0) (0) = 0 ∧
      lp_weighted_centi (10000) (10000) (10000) (10000) (10000) = 10000) := by decide

/-- The coverage guard is inclusive at an exact 25% untrustworthy share. -/
theorem lp_coverage_complete_boundary :
    (lp_coverage_complete (12) (2) (1) = true ∧
      lp_coverage_complete (12) (3) (0) = true ∧
      lp_coverage_complete (11) (4) (0) = false ∧
      lp_coverage_complete (0) (0) (0) = false) := by decide

/-- Evidence level needs complete coverage, four active weeks and ten scored closes. -/
theorem lp_evidence_level_gate :
    (lp_evidence_level (4) (10) (true) = 2 ∧
      lp_evidence_level (4) (10) (false) = 1 ∧
      lp_evidence_level (2) (4) (false) = 1 ∧
      lp_evidence_level (1) (4) (false) = 0) := by decide

/-- Profit source: exactly 60% wins the source, one unit below is mixed. -/
theorem lp_profit_source_share_boundary :
    (lp_profit_source (true) (60) (20) (20) = 0 ∧
      lp_profit_source (true) (59) (21) (20) = 3 ∧
      lp_profit_source (true) (60) (40) (0) = 0 ∧
      lp_profit_source (true) (30) (30) (0) = 3 ∧
      lp_profit_source (false) (100) (0) (0) = 4 ∧
      lp_profit_source (true) (0) (0) (0) = 3) := by decide

/-- Profit-factor threshold is inclusive (`>=`); zero priced closes always fails. -/
theorem promotion_profit_factor_boundary :
    (promotion_profit_factor_pass (10) (1100000000) (1000000000) (1100000) (false) = true ∧
      promotion_profit_factor_pass (10) (1099999999) (1000000000) (1100000) (false) = false ∧
      promotion_profit_factor_pass (0) (1100000000) (1000000000) (1100000) (false) = false ∧
      promotion_profit_factor_pass (10) (1) (0) (1100000) (true) = true) := by decide

/-- Mean net PnL is strictly above the floor and fails on a negative net. -/
theorem promotion_mean_net_pnl_boundary :
    (promotion_mean_net_pnl_pass (2) (false) (1) (0) = true ∧
      promotion_mean_net_pnl_pass (2) (false) (0) (0) = false ∧
      promotion_mean_net_pnl_pass (2) (true) (5) (0) = false) := by decide

/-- Max drawdown is inclusive at the ceiling and requires a positive deposit base. -/
theorem promotion_max_drawdown_boundary :
    (promotion_max_drawdown_pass (true) (200000000000) (1000000000000) (200000) = true ∧
      promotion_max_drawdown_pass (true) (200000000001) (1000000000000) (200000) = false ∧
      promotion_max_drawdown_pass (false) (0) (1000) (200000) = false) := by decide

/-- Observed-label thresholds: 50% drain collapse, 5x/2x wash band, 500%/100% spike band. -/
theorem systemone_label_thresholds :
    (drain_collapsed (499) (1000) = true ∧
      drain_collapsed (500) (1000) = false ∧
      drain_cleared (1000) (1000) (1000) = true ∧
      drain_cleared (799) (1000) (1000) = false ∧
      wash_peak_at_least_5 (5000) (1000) = true ∧
      wash_peak_at_least_5 (4999) (1000) = false ∧
      wash_collapsed (1250) (1000) (5000) (1000) = true ∧
      wash_collapsed (1251) (1000) (5000) (1000) = false ∧
      wash_peak_below_2 (1999) (1000) = true ∧
      wash_peak_below_2 (2000) (1000) = false) := by decide

theorem systemone_spike_thresholds :
    (spike_peak_at_least_500 (1) (73) = true ∧
      spike_peak_at_least_500 (1) (74) = false ∧
      spike_collapsed (250) (73) (1000) (73) = true ∧
      spike_collapsed (251) (73) (1000) (73) = false ∧
      spike_peak_below_100 (100) (36500) = false ∧
      spike_peak_below_100 (99) (36500) = true) := by decide
/-! ## TA indicator fixed-point decisions (TA slice) -/

theorem ta_indicator_fixed_point_pins :
    ta_fib_support_bps 30000000 10000000 20000000 = 5000 ∧
    ta_fib_at_fib 30000000 10000000 20000000 = true ∧
    ta_fib_at_support 30000000 10000000 20000000 false = true ∧
    ta_fib_broken 30000000 10000000 13000000 = true ∧
    ta_fib_at_support 30000000 10000000 13000000 true = false ∧
    ta_fib_support_bps 10000000 10000000 10000000 = 0 ∧
    ta_ath_bidask_proximity 95000000 100000000 true = true ∧
    ta_ath_bidask_proximity 94999999 100000000 true = false ∧
    ta_ath_bidask_proximity 100000000 100000000 false = false := by decide

/-! ## Range-stats integer counters (range-stats family) -/

theorem range_stats_advance_pins :
    (range_stats_advance true 1000 2000 10000 15000 true).in_range_ms = 6000 ∧
    (range_stats_advance true 1000 2000 10000 15000 true).tracked_ms = 7000 ∧
    (range_stats_advance true 1000 2000 10000 5000 true).in_range_ms = 1000 ∧
    (range_stats_advance true 1000 2000 10000 5000 true).last_observed_at_ms = 10000 ∧
    (range_stats_advance false 50 50 50 500 true).last_observed_at_ms = 500 := by decide

theorem range_stats_advance_first_observation_seeds_zero (now : Nat) (inRange : Bool) :
    (range_stats_advance false 999 999 999 now inRange).tracked_ms = 0 ∧
      (range_stats_advance false 999 999 999 now inRange).in_range_ms = 0 := by
  simp [range_stats_advance]

theorem range_stats_trusted_requires_positive_tracked
    (minTracked : Nat) (valid has : Bool) :
    range_stats_trusted has 0 valid minTracked = false := by
  simp [range_stats_trusted]

/-! ## System One pure advisory math (fixed-point) -/

theorem systemone_advisory_math_pins :
    systemone_drain_label 10000000 20000000 9999999 3 = 2 ∧
    systemone_drain_label 10000000 20000000 10000000 3 = 0 ∧
    systemone_drain_label 800000 1000000 800000 3 = 1 ∧
    systemone_wash_label 5000000 1250000 2 = 2 ∧
    systemone_wash_label 5000000 1250001 2 = 0 ∧
    systemone_wash_label 1999999 1999999 2 = 1 ∧
    systemone_spike_label 50000 12500 2 = 2 ∧
    systemone_spike_label 9999 9999 2 = 1 ∧
    (systemone_stress_halve true true true 500000 350000 100000000 10000000).halved = true ∧
    (systemone_stress_halve true true true 500000 350000 100000000 10000000).size_micro = 50000000 ∧
    (systemone_stress_halve true true true 900000 350000 15000000 10000000).floored = true ∧
    (systemone_stress_halve true true true 900000 350000 15000000 10000000).size_micro = 10000000 ∧
    systemone_within_daily_budget 5000000 5000000 = true ∧
    systemone_within_daily_budget 5000000 5000001 = false ∧
    systemone_chunk_count 4 3 = 2 ∧
    systemone_chunk_count 10 0 = 10 ∧
    systemone_volatility_bucket true 2000 = 2 ∧
    systemone_drift_bucket true 3 = 4 := by decide

/-- The stress-halve floor never exceeds the full size (never halving UP): a
full size below the min-size floor still yields `full`, not the floor. -/
theorem systemone_stress_halve_floor_never_exceeds_full_pin :
    (systemone_stress_halve true true true 900000 350000 8000000 10000000).size_micro = 8000000 ∧
      (systemone_stress_halve true true true 900000 350000 8000000 10000000).floored = true := by
  decide




/-! ## Derived capital policy (AX-CAP) integer kernel laws -/

private theorem valid_inputs_false_of_bad
    (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int)
    (overheadKnown : Bool)
    (h : ¬ (overheadKnown = true ∧ 0 < equity ∧ 0 < fixed ∧ 0 < multiple ∧
      0 ≤ prep ∧ prep < 10000 ∧ 0 < perPos ∧ perPos ≤ 10000 ∧
      0 < deployed ∧ deployed ≤ 10000 ∧ perPos ≤ deployed ∧ 1 ≤ staticMax ∧
      0 < staticCeiling ∧ 0 ≤ staticFloor)) :
    capital_policy_valid_inputs equity perPos deployed staticMax staticCeiling
      fixed multiple prep staticFloor overheadKnown = false := by
  cases overheadKnown <;> simp [capital_policy_valid_inputs] at h ⊢
  · omega

/-- A disabled policy is `off` with zeroed outputs, whatever the inputs say. -/
theorem derive_capital_policy_disabled_off :
    ∀ (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int)
      (overheadKnown : Bool),
      derive_capital_policy false equity perPos deployed staticMax staticCeiling fixed
        multiple prep overheadKnown staticFloor = capital_policy_off := by
  intro equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor overheadKnown
  simp [derive_capital_policy]

/-- Unknown overhead fails closed to `refused`. -/
theorem derive_capital_policy_refuses_unknown_overhead :
    ∀ (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int),
      derive_capital_policy true equity perPos deployed staticMax staticCeiling fixed
        multiple prep false staticFloor = capital_policy_refused := by
  intro equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor
  simp [derive_capital_policy, capital_policy_valid_inputs]

/-- Non-positive equity fails closed to `refused` (never sizes a fallback ticket). -/
theorem derive_capital_policy_refuses_nonpositive_equity :
    ∀ (equity : Int) (perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int)
      (overheadKnown : Bool),
      equity ≤ 0 →
      derive_capital_policy true equity perPos deployed staticMax staticCeiling fixed
        multiple prep overheadKnown staticFloor = capital_policy_refused := by
  intro equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor overheadKnown h
  have hbad : capital_policy_valid_inputs equity perPos deployed staticMax staticCeiling
      fixed multiple prep staticFloor overheadKnown = false := by
    apply valid_inputs_false_of_bad
    omega
  simp [derive_capital_policy, hbad]

/-- Non-positive fixed overhead fails closed to `refused`. -/
theorem derive_capital_policy_refuses_nonpositive_overhead :
    ∀ (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int)
      (overheadKnown : Bool),
      fixed ≤ 0 →
      derive_capital_policy true equity perPos deployed staticMax staticCeiling fixed
        multiple prep overheadKnown staticFloor = capital_policy_refused := by
  intro equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor overheadKnown h
  have hbad : capital_policy_valid_inputs equity perPos deployed staticMax staticCeiling
      fixed multiple prep staticFloor overheadKnown = false := by
    apply valid_inputs_false_of_bad
    omega
  simp [derive_capital_policy, hbad]

/-- Prep slippage outside `[0, 1)` fails closed to `refused`. -/
theorem derive_capital_policy_refuses_invalid_prep_slippage :
    ∀ (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int)
      (overheadKnown : Bool),
      (prep < 0 ∨ 10000 ≤ prep) →
      derive_capital_policy true equity perPos deployed staticMax staticCeiling fixed
        multiple prep overheadKnown staticFloor = capital_policy_refused := by
  intro equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor overheadKnown h
  have hbad : capital_policy_valid_inputs equity perPos deployed staticMax staticCeiling
      fixed multiple prep staticFloor overheadKnown = false := by
    apply valid_inputs_false_of_bad
    omega
  simp [derive_capital_policy, hbad]

/-- Invalid percentage knobs (non-positive, >10000 bps, or per-position above
deployed) fail closed to `refused`. -/
theorem derive_capital_policy_refuses_invalid_percentages :
    ∀ (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int)
      (overheadKnown : Bool),
      (perPos ≤ 0 ∨ 10000 < perPos ∨ deployed ≤ 0 ∨ 10000 < deployed ∨ deployed < perPos) →
      derive_capital_policy true equity perPos deployed staticMax staticCeiling fixed
        multiple prep overheadKnown staticFloor = capital_policy_refused := by
  intro equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor overheadKnown h
  have hbad : capital_policy_valid_inputs equity perPos deployed staticMax staticCeiling
      fixed multiple prep staticFloor overheadKnown = false := by
    apply valid_inputs_false_of_bad
    omega
  simp [derive_capital_policy, hbad]

/-- A negative static minimum ticket floor fails closed to `refused`. -/
theorem derive_capital_policy_refuses_negative_static_floor :
    ∀ (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Int)
      (overheadKnown : Bool),
      staticFloor < 0 →
      derive_capital_policy true equity perPos deployed staticMax staticCeiling fixed
        multiple prep overheadKnown staticFloor = capital_policy_refused := by
  intro equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor overheadKnown h
  have hbad : capital_policy_valid_inputs equity perPos deployed staticMax staticCeiling
      fixed multiple prep staticFloor overheadKnown = false := by
    apply valid_inputs_false_of_bad
    omega
  simp [derive_capital_policy, hbad]

/-- The overhead floor uses ceiling division and never under-protects: it
covers `fixed × multiple` at full precision (no truncation shortfall). -/
private theorem cap_overhead_floor_never_under_protects
    (fixed multiple prep : Nat) (hprep : prep < 10000) :
    fixed * multiple ≤ cap_overhead_floor fixed multiple prep * (10000 - prep) := by
  unfold cap_overhead_floor ceil_div
  have hb : 0 < 10000 - prep := by omega
  have hdm := Nat.div_add_mod (fixed * multiple + (10000 - prep) - 1) (10000 - prep)
  have hlt := Nat.mod_lt (fixed * multiple + (10000 - prep) - 1) hb
  rw [Nat.mul_comm] at hdm
  omega

/-- The effective minimum ticket floor never under-protects: it covers
`fixed × multiple` at full precision (no truncation shortfall). -/
theorem cap_min_ticket_floor_never_under_protects
    (fixed multiple prep staticFloor : Nat) (hprep : prep < 10000) :
    fixed * multiple ≤
      cap_min_ticket_floor fixed multiple prep staticFloor * (10000 - prep) := by
  unfold cap_min_ticket_floor
  have hover := cap_overhead_floor_never_under_protects fixed multiple prep hprep
  have hle :
      cap_overhead_floor fixed multiple prep ≤
        max staticFloor (cap_overhead_floor fixed multiple prep) :=
    Nat.le_max_right _ _
  exact Nat.le_trans hover (Nat.mul_le_mul_right (10000 - prep) hle)

/-- The effective minimum ticket floor respects the static floor: the static
minimum can only raise the derived floor, never lower it. -/
theorem cap_min_ticket_floor_respects_static_floor
    (fixed multiple prep staticFloor : Nat) :
    staticFloor ≤ cap_min_ticket_floor fixed multiple prep staticFloor := by
  unfold cap_min_ticket_floor
  exact Nat.le_max_left _ _

/-- A static ticket ceiling below the effective floor refuses (the dust-ticket
refusal). -/
theorem derive_capital_policy_refuses_ceiling_below_floor
    (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Nat)
    (overheadKnown : Bool)
    (hvalid : capital_policy_valid_inputs (Int.ofNat equity) (Int.ofNat perPos)
      (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
      (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) (Int.ofNat staticFloor)
      overheadKnown = true)
    (hceil : staticCeiling <
      cap_min_ticket_floor fixed multiple prep staticFloor) :
    derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
      (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
      (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) overheadKnown
      (Int.ofNat staticFloor) = capital_policy_refused := by
  unfold derive_capital_policy
  simp only [Bool.not_true, Bool.false_eq_true, ite_false]
  rw [if_pos hvalid]
  unfold derive_capital_policy_core
  simp [hceil]

/-- Status `1` (`derived`) means the policy passed validation and both refusal
gates, so its fields are exactly the derived kernel's arithmetic. -/
theorem derive_capital_policy_status_one_eq_derived
    (equity_micro per_position_bps deployed_bps static_max_positions
      static_ceiling_micro fixed_overhead_micro overhead_multiple_bps
      prep_slippage_bps static_min_ticket_floor_micro : Int)
    (h : (derive_capital_policy true equity_micro per_position_bps deployed_bps
      static_max_positions static_ceiling_micro fixed_overhead_micro
      overhead_multiple_bps prep_slippage_bps true static_min_ticket_floor_micro).status = 1) :
    derive_capital_policy true equity_micro per_position_bps deployed_bps
      static_max_positions static_ceiling_micro fixed_overhead_micro
      overhead_multiple_bps prep_slippage_bps true static_min_ticket_floor_micro =
      derive_capital_policy_derived equity_micro.toNat per_position_bps.toNat
        deployed_bps.toNat static_max_positions.toNat static_ceiling_micro.toNat
        fixed_overhead_micro.toNat overhead_multiple_bps.toNat prep_slippage_bps.toNat
        static_min_ticket_floor_micro.toNat := by
  unfold derive_capital_policy at h ⊢
  simp only [Bool.not_true, Bool.false_eq_true, ite_false] at h ⊢
  by_cases hv : capital_policy_valid_inputs equity_micro per_position_bps deployed_bps
      static_max_positions static_ceiling_micro fixed_overhead_micro
      overhead_multiple_bps prep_slippage_bps static_min_ticket_floor_micro true = true
  · rw [if_pos hv] at h ⊢
    unfold derive_capital_policy_core at h ⊢
    by_cases hc : static_ceiling_micro.toNat <
        cap_min_ticket_floor fixed_overhead_micro.toNat overhead_multiple_bps.toNat
          prep_slippage_bps.toNat static_min_ticket_floor_micro.toNat
    · rw [if_pos hc] at h
      simp [capital_policy_refused] at h
    · rw [if_neg hc] at h ⊢
      by_cases hd : cap_deployed_ceiling equity_micro.toNat deployed_bps.toNat <
          cap_ticket_clamped (cap_ticket_raw equity_micro.toNat per_position_bps.toNat)
            (cap_min_ticket_floor fixed_overhead_micro.toNat overhead_multiple_bps.toNat
              prep_slippage_bps.toNat static_min_ticket_floor_micro.toNat)
            static_ceiling_micro.toNat
      · rw [if_pos hd] at h
        simp [capital_policy_refused] at h
      · rw [if_neg hd] at h ⊢
  · rw [if_neg hv] at h
    simp [capital_policy_refused] at h

/-- Status `1` for Nat-wrapped inputs certifies the input shape and ceiling fit. -/
theorem derive_capital_policy_status_one_conditions
    (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Nat)
    (h : (derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
      (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
      (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
      (Int.ofNat staticFloor)).status = 1) :
    cap_min_ticket_floor fixed multiple prep staticFloor ≤ staticCeiling ∧
      cap_ticket_clamped (cap_ticket_raw equity perPos)
        (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling ≤
        cap_deployed_ceiling equity deployed := by
  unfold derive_capital_policy at h
  simp only [Bool.not_true, Bool.false_eq_true, ite_false] at h
  by_cases hv : capital_policy_valid_inputs (Int.ofNat equity) (Int.ofNat perPos)
      (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
      (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) (Int.ofNat staticFloor)
      true = true
  · rw [if_pos hv] at h
    unfold derive_capital_policy_core at h
    simp only [Int.ofNat_eq_natCast, Int.toNat_natCast] at h
    by_cases hc : staticCeiling < cap_min_ticket_floor fixed multiple prep staticFloor
    · rw [if_pos hc] at h
      simp [capital_policy_refused] at h
    · rw [if_neg hc] at h
      have hc' : cap_min_ticket_floor fixed multiple prep staticFloor ≤ staticCeiling := by omega
      by_cases hd : cap_deployed_ceiling equity deployed <
          cap_ticket_clamped (cap_ticket_raw equity perPos)
            (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling
      · rw [if_pos hd] at h
        simp [capital_policy_refused] at h
      · rw [if_neg hd] at h
        exact ⟨hc', by omega⟩
  · rw [if_neg hv] at h
    simp [capital_policy_refused] at h

/-- Derived policy bounds when `status == 1`: the ticket is clamped into
`[floor, staticCeiling]`. -/
theorem derive_capital_policy_status_one_ticket_bounds
    (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Nat)
    (h : (derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
      (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
      (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
      (Int.ofNat staticFloor)).status = 1) :
    Int.ofNat (cap_min_ticket_floor fixed multiple prep staticFloor) ≤
        (derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
          (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
          (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
          (Int.ofNat staticFloor)).ticketMicro ∧
      (derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
          (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
          (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
          (Int.ofNat staticFloor)).ticketMicro ≤
        Int.ofNat staticCeiling := by
  have hcond := derive_capital_policy_status_one_conditions equity perPos deployed staticMax
    staticCeiling fixed multiple prep staticFloor h
  have heq := derive_capital_policy_status_one_eq_derived (Int.ofNat equity) (Int.ofNat perPos)
    (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling) (Int.ofNat fixed)
    (Int.ofNat multiple) (Int.ofNat prep) (Int.ofNat staticFloor) h
  rw [heq]
  unfold derive_capital_policy_derived
  have hclampFloor : cap_min_ticket_floor fixed multiple prep staticFloor ≤
      cap_ticket_clamped (cap_ticket_raw equity perPos)
        (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling := by
    unfold cap_ticket_clamped
    have h1 : cap_min_ticket_floor fixed multiple prep staticFloor ≤
        max (cap_ticket_raw equity perPos)
          (cap_min_ticket_floor fixed multiple prep staticFloor) :=
      Nat.le_max_right _ _
    exact Nat.le_min_of_le_of_le h1 hcond.1
  have hclampCeil : cap_ticket_clamped (cap_ticket_raw equity perPos)
        (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling ≤ staticCeiling := by
    unfold cap_ticket_clamped
    exact Nat.min_le_right _ _
  exact ⟨Int.ofNat_le.mpr hclampFloor, Int.ofNat_le.mpr hclampCeil⟩

/-- Derived policy bounds when `status == 1`: the count is clamped into
`[1, staticMaxPositions]`. -/
theorem derive_capital_policy_status_one_max_positions_bounds
    (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Nat)
    (h : (derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
      (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
      (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
      (Int.ofNat staticFloor)).status = 1) :
    1 ≤ (derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
          (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
          (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
          (Int.ofNat staticFloor)).maxPositions ∧
      (derive_capital_policy true (Int.ofNat equity) (Int.ofNat perPos)
          (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
          (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
          (Int.ofNat staticFloor)).maxPositions ≤
        Int.ofNat staticMax := by
  unfold derive_capital_policy at h
  simp only [Bool.not_true, Bool.false_eq_true, ite_false] at h
  by_cases hv : capital_policy_valid_inputs (Int.ofNat equity) (Int.ofNat perPos)
      (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
      (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) (Int.ofNat staticFloor)
      true = true
  · have hvalidNat : 1 ≤ staticMax := by
      simp [capital_policy_valid_inputs, decide_eq_true_eq] at hv
      omega
    rw [if_pos hv] at h
    unfold derive_capital_policy_core at h
    simp only [Int.ofNat_eq_natCast, Int.toNat_natCast] at h
    by_cases hc : staticCeiling < cap_min_ticket_floor fixed multiple prep staticFloor
    · rw [if_pos hc] at h
      simp [capital_policy_refused] at h
    · rw [if_neg hc] at h
      by_cases hd : cap_deployed_ceiling equity deployed <
          cap_ticket_clamped (cap_ticket_raw equity perPos)
            (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling
      · rw [if_pos hd] at h
        simp [capital_policy_refused] at h
      · rw [if_neg hd] at h
        have heq := derive_capital_policy_status_one_eq_derived (Int.ofNat equity)
          (Int.ofNat perPos) (Int.ofNat deployed) (Int.ofNat staticMax)
          (Int.ofNat staticCeiling) (Int.ofNat fixed) (Int.ofNat multiple)
          (Int.ofNat prep) (Int.ofNat staticFloor) (by
            unfold derive_capital_policy
            simp only [Bool.not_true, Bool.false_eq_true, ite_false]
            rw [if_pos hv]
            unfold derive_capital_policy_core
            simp only [Int.ofNat_eq_natCast, Int.toNat_natCast]
            rw [if_neg hc, if_neg hd]
            rfl)
        rw [heq]
        simp only [Int.ofNat_eq_natCast, Int.toNat_natCast]
        unfold derive_capital_policy_derived
        simp only
        have hlo : 1 ≤ cap_max_positions_clamped (cap_deployed_ceiling equity deployed)
            (cap_ticket_clamped (cap_ticket_raw equity perPos)
              (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling) staticMax := by
          unfold cap_max_positions_clamped
          exact Nat.le_min_of_le_of_le (Nat.le_max_right _ _) hvalidNat
        have hhi : cap_max_positions_clamped (cap_deployed_ceiling equity deployed)
            (cap_ticket_clamped (cap_ticket_raw equity perPos)
              (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling) staticMax ≤
              staticMax := by
          unfold cap_max_positions_clamped
          exact Nat.min_le_right _ _
        exact ⟨Int.ofNat_le.mpr hlo, Int.ofNat_le.mpr hhi⟩
  · rw [if_neg hv] at h
    simp [capital_policy_refused] at h

/-- Floor clamping prevents dust tickets: whenever the raw percentage ticket is
below the effective floor and the floor fits under the ceiling, the clamped
ticket equals the floor (never the dust raw value) with floor binding. -/
theorem derive_capital_policy_floor_clamps_dust
    (equity perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Nat)
    (hdust : cap_ticket_raw equity perPos <
      cap_min_ticket_floor fixed multiple prep staticFloor)
    (hfit : cap_min_ticket_floor fixed multiple prep staticFloor ≤ staticCeiling) :
    (derive_capital_policy_derived equity perPos deployed staticMax staticCeiling
        fixed multiple prep staticFloor).ticketMicro =
        Int.ofNat (cap_min_ticket_floor fixed multiple prep staticFloor) ∧
      (derive_capital_policy_derived equity perPos deployed staticMax staticCeiling
        fixed multiple prep staticFloor).binding = 2 := by
  have hclamp : cap_ticket_clamped (cap_ticket_raw equity perPos)
      (cap_min_ticket_floor fixed multiple prep staticFloor) staticCeiling =
      cap_min_ticket_floor fixed multiple prep staticFloor := by
    unfold cap_ticket_clamped
    rw [Nat.max_eq_right (Nat.le_of_lt hdust), Nat.min_eq_left hfit]
  simp only [derive_capital_policy_derived]
  simp [hdust, hclamp]

/-- Equity monotonicity: holding the policy knobs fixed, raising equity never
lowers the deployed ceiling (floor division is monotone). -/
theorem cap_deployed_ceiling_monotone_equity
    (e1 e2 deployedBps : Nat) (h : e1 ≤ e2) :
    cap_deployed_ceiling e1 deployedBps ≤ cap_deployed_ceiling e2 deployedBps := by
  unfold cap_deployed_ceiling
  exact Nat.div_le_div_right (Nat.mul_le_mul_right deployedBps h)

/-- `max` monotonicity for the clamped ticket. -/
private theorem max_le_max_of_le (a b c d : Nat) (h1 : a ≤ b) (h2 : c ≤ d) :
    max a c ≤ max b d := by
  by_cases hac : a ≤ c
  · rw [Nat.max_eq_right hac]
    exact Nat.le_trans h2 (Nat.le_max_right b d)
  · rw [Nat.max_eq_left (by omega)]
    exact Nat.le_trans h1 (Nat.le_max_left b d)

/-- Equity monotonicity: the clamped ticket never falls when equity rises. -/
theorem derive_capital_policy_ticket_monotone_equity
    (e1 e2 perPos deployed staticMax staticCeiling fixed multiple prep staticFloor : Nat)
    (he : e1 ≤ e2) :
    (derive_capital_policy_derived e1 perPos deployed staticMax staticCeiling fixed multiple
        prep staticFloor).ticketMicro ≤
      (derive_capital_policy_derived e2 perPos deployed staticMax staticCeiling fixed multiple
        prep staticFloor).ticketMicro := by
  unfold derive_capital_policy_derived
  have hraw : cap_ticket_raw e1 perPos ≤ cap_ticket_raw e2 perPos := by
    unfold cap_ticket_raw
    exact Nat.div_le_div_right (Nat.mul_le_mul_right perPos he)
  have hmax := max_le_max_of_le (cap_ticket_raw e1 perPos) (cap_ticket_raw e2 perPos)
    (cap_min_ticket_floor fixed multiple prep staticFloor)
    (cap_min_ticket_floor fixed multiple prep staticFloor)
    hraw (Nat.le_refl _)
  exact Int.ofNat_le.mpr (min_const_right_mono _ _ staticCeiling hmax)

/-- Equity monotonicity: holding the policy knobs fixed, if the policy derives
at `equity1 ≤ equity2` then `ticket1 ≤ ticket2` and
`deployedCeiling1 ≤ deployedCeiling2`. -/
theorem derive_capital_policy_monotone_equity
    (equity1 equity2 perPos deployed staticMax staticCeiling fixed multiple prep
      staticFloor : Nat)
    (he : equity1 ≤ equity2)
    (h1 : (derive_capital_policy true (Int.ofNat equity1) (Int.ofNat perPos)
        (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
        (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
        (Int.ofNat staticFloor)).status = 1)
    (h2 : (derive_capital_policy true (Int.ofNat equity2) (Int.ofNat perPos)
        (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
        (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) true
        (Int.ofNat staticFloor)).status = 1) :
    (derive_capital_policy true (Int.ofNat equity1) (Int.ofNat perPos) (Int.ofNat deployed)
        (Int.ofNat staticMax) (Int.ofNat staticCeiling) (Int.ofNat fixed)
        (Int.ofNat multiple) (Int.ofNat prep) true (Int.ofNat staticFloor)).ticketMicro ≤
      (derive_capital_policy true (Int.ofNat equity2) (Int.ofNat perPos) (Int.ofNat deployed)
        (Int.ofNat staticMax) (Int.ofNat staticCeiling) (Int.ofNat fixed)
        (Int.ofNat multiple) (Int.ofNat prep) true (Int.ofNat staticFloor)).ticketMicro ∧
    (derive_capital_policy true (Int.ofNat equity1) (Int.ofNat perPos) (Int.ofNat deployed)
        (Int.ofNat staticMax) (Int.ofNat staticCeiling) (Int.ofNat fixed)
        (Int.ofNat multiple) (Int.ofNat prep) true (Int.ofNat staticFloor)).deployedCeilingMicro ≤
      (derive_capital_policy true (Int.ofNat equity2) (Int.ofNat perPos) (Int.ofNat deployed)
        (Int.ofNat staticMax) (Int.ofNat staticCeiling) (Int.ofNat fixed)
        (Int.ofNat multiple) (Int.ofNat prep) true (Int.ofNat staticFloor)).deployedCeilingMicro := by
  have heq1 := derive_capital_policy_status_one_eq_derived (Int.ofNat equity1)
    (Int.ofNat perPos) (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
    (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) (Int.ofNat staticFloor) h1
  have heq2 := derive_capital_policy_status_one_eq_derived (Int.ofNat equity2)
    (Int.ofNat perPos) (Int.ofNat deployed) (Int.ofNat staticMax) (Int.ofNat staticCeiling)
    (Int.ofNat fixed) (Int.ofNat multiple) (Int.ofNat prep) (Int.ofNat staticFloor) h2
  rw [heq1, heq2]
  refine ⟨derive_capital_policy_ticket_monotone_equity equity1 equity2 perPos deployed
    staticMax staticCeiling fixed multiple prep staticFloor he, ?_⟩
  unfold derive_capital_policy_derived
  exact Int.ofNat_le.mpr (cap_deployed_ceiling_monotone_equity equity1 equity2 deployed he)

/-- Concrete derived pin (`$100` equity, 25% ticket, 80% deployed, $29 fixed
overhead × 2, 0.5% prep slippage, $500 ceiling, 12 max, zero static floor):
floor `58291458` micro-USD, ticket clamped up to the floor, one position. -/
theorem derive_capital_policy_pin_small_floor :
    derive_capital_policy true (100000000 : Int) 2500 8000 12 500000000 29000000 20000 50 true 0 =
      { status := 1, binding := 2, minTicketFloorMicro := 58291458,
        ticketMicro := 58291458, deployedCeilingMicro := 80000000, maxPositions := 1 } := by
  decide

/-- Concrete derived pin (`$5,000` equity): static ceiling binds the ticket and
the derived count is 8. -/
theorem derive_capital_policy_pin_medium_ceiling :
    derive_capital_policy true (5000000000 : Int) 2500 8000 12 500000000 29000000 20000 50 true 0 =
      { status := 1, binding := 3, minTicketFloorMicro := 58291458,
        ticketMicro := 500000000, deployedCeilingMicro := 4000000000, maxPositions := 8 } := by
  decide

/-- Concrete derived pin where the static minimum ticket floor dominates the
overhead floor (`$100` static floor vs `$58.29` overhead floor): the floor and
clamped ticket are the static floor, with min-ticket-floor binding. -/
theorem derive_capital_policy_pin_static_floor_dominates :
    derive_capital_policy true (1000000000 : Int) 500 8000 12 500000000 29000000 20000 50 true
        100000000 =
      { status := 1, binding := 2, minTicketFloorMicro := 100000000,
        ticketMicro := 100000000, deployedCeilingMicro := 800000000, maxPositions := 8 } := by
  decide

/-- Concrete derived pin where `raw == floor == staticCeiling`: the ticket is
pinned at the boundary with per-position-pct binding (no clamp moved it). -/
theorem derive_capital_policy_pin_exact_boundary :
    derive_capital_policy true (58291458 : Int) 10000 10000 12 58291458 29000000 20000 50 true 0 =
      { status := 1, binding := 1, minTicketFloorMicro := 58291458,
        ticketMicro := 58291458, deployedCeilingMicro := 58291458, maxPositions := 1 } := by
  decide

/-- Negative control: a negative static minimum ticket floor refuses. -/
theorem derive_capital_policy_pin_negative_static_floor_refused :
    derive_capital_policy true (100000000 : Int) 2500 8000 12 500000000 29000000 20000 50 true (-1) =
      capital_policy_refused := by
  decide

/-- Negative control: a static ceiling below the floor refuses rather than
sizing a dust ticket. -/
theorem derive_capital_policy_pin_dust_ceiling_refused :
    derive_capital_policy true (100000000 : Int) 2500 8000 12 20000000 29000000 20000 50 true 0 =
      capital_policy_refused := by
  decide


/-! ## Wave-riding exit state machine (Issue #554) integer kernel laws -/

private theorem wave_riding_valid_cases
    {prevPeak prevFloor : Int} {prevStage hs tp1 tp2 tp3 soft tight : Nat}
    (h : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight = true) :
    1 ≤ hs ∧ hs ≤ 10000 ∧ tp1 ≤ tp2 ∧ tp2 ≤ tp3 ∧ 1 ≤ tight ∧ tight ≤ soft ∧
      prevStage ≤ 3 ∧ prevFloor ≤ prevPeak := by
  simp only [wave_riding_valid_inputs, wave_riding_valid_config, wave_riding_valid_state,
    Bool.and_eq_true, decide_eq_true_eq] at h
  omega

theorem wave_riding_security_exit_unsuppressable
    (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int) (prevArmed : Bool)
    (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int) :
    (wave_riding_step true pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).action = 1 := by
  simp [wave_riding_step]

theorem wave_riding_hard_stop_unsuppressable
    (securityBreach : Bool) (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int)
    (prevArmed : Bool) (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int)
    (hvalid : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight = true)
    (hstop : pnl ≤ -(Int.ofNat hs)) :
    (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).action = 1 ∧
    ((wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).reason = 1 ∨
     (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).reason = 2) := by
  cases securityBreach
  · simp only [wave_riding_step, Bool.false_eq_true, ite_false]
    simp only [hvalid, Bool.not_true, Bool.false_eq_true, ite_false]
    rw [ite_eq_left hstop]
    simp
  · simp [wave_riding_step]

theorem wave_riding_peak_monotonic
    (securityBreach : Bool) (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int)
    (prevArmed : Bool) (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int) :
    prevPeak ≤
      (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
        tp1 tp2 tp3 soft tight stagnant stagMin).nextPeakBps := by
  cases securityBreach
  · cases hvc : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight
    · simp only [wave_riding_step, hvc, Bool.false_eq_true, Bool.not_false, ite_false]
      simp
    · simp only [wave_riding_step, hvc, Bool.false_eq_true, Bool.not_true, ite_false]
      split <;> try split <;> try split <;> try split <;> try split <;> try split <;>
        simp_all
      all_goals dsimp; omega
  · simp [wave_riding_step]

theorem wave_riding_stage_monotonic
    (securityBreach : Bool) (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int)
    (prevArmed : Bool) (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int) :
    prevStage ≤
      (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
        tp1 tp2 tp3 soft tight stagnant stagMin).nextStage := by
  cases securityBreach
  · cases hvc : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight
    · simp only [wave_riding_step, hvc, Bool.false_eq_true, Bool.not_false, ite_false]
      simp
    · simp only [wave_riding_step, hvc, Bool.false_eq_true, Bool.not_true, ite_false]
      split <;> try split <;> try split <;> try split <;> try split <;> try split <;>
        simp_all
      all_goals dsimp; omega
  · simp [wave_riding_step]

theorem wave_riding_floor_monotonic
    (securityBreach : Bool) (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int)
    (prevArmed : Bool) (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int) :
    prevFloor ≤
      (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
        tp1 tp2 tp3 soft tight stagnant stagMin).nextFloorBps := by
  cases securityBreach
  · by_cases hvc : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight
    · simp only [wave_riding_step, hvc, Bool.not_true, Bool.false_eq_true, ite_false]
      split <;> try split <;> try split <;> try split <;> try split <;> try split <;>
        simp_all
      all_goals dsimp; omega
    · simp [wave_riding_step, hvc]
  · simp [wave_riding_step]

theorem wave_riding_floor_le_peak
    (securityBreach : Bool) (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int)
    (prevArmed : Bool) (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int)
    (hle : prevFloor ≤ prevPeak) :
    (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).nextFloorBps ≤
      (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
        tp1 tp2 tp3 soft tight stagnant stagMin).nextPeakBps := by
  cases securityBreach
  · by_cases hvc : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight
    · simp only [wave_riding_step, hvc, Bool.not_true, Bool.false_eq_true, ite_false]
      split <;> try split <;> try split <;> try split <;> try split <;> try split <;>
        simp_all
      all_goals dsimp; omega
    · simp [wave_riding_step, hvc, hle]
  · simp [wave_riding_step, hle]

theorem wave_riding_armed_sticky
    (securityBreach : Bool) (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int)
    (prevArmed : Bool) (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int)
    (harm : prevArmed = true) :
    (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).nextArmed = true := by
  cases securityBreach
  · subst harm
    by_cases hvc : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight
    · simp only [wave_riding_step, hvc, Bool.not_true, Bool.false_eq_true, ite_false,
        Bool.true_or]
      split <;> try split <;> try split <;> try split <;> try split <;> try split <;>
        simp_all
      all_goals simp
    · simp [wave_riding_step, hvc]
  · simp [wave_riding_step, harm]

theorem wave_riding_security_beats_invalid_config
    (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int) (prevArmed : Bool)
    (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int)
    (_hbad : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight = false) :
    (wave_riding_step true pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).reason = 1 ∧
    (wave_riding_step true pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).action = 1 := by
  simp [wave_riding_step]

theorem wave_riding_invalid_config_holds_preserved
    (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int) (prevArmed : Bool)
    (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int)
    (hbad : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight = false) :
    (wave_riding_step false pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).action = 0 ∧
    (wave_riding_step false pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).reason = 5 ∧
    (wave_riding_step false pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).nextPeakBps = prevPeak ∧
    (wave_riding_step false pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).nextStage = prevStage ∧
    (wave_riding_step false pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).nextFloorBps = prevFloor ∧
    (wave_riding_step false pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).nextArmed = prevArmed := by
  simp [wave_riding_step, hbad]

private theorem wave_riding_reached_stage_le_three
    (pnl : Int) (tp1 tp2 tp3 : Nat) :
    wave_riding_reached_stage pnl tp1 tp2 tp3 ≤ 3 := by
  unfold wave_riding_reached_stage
  split
  · omega
  · split
    · omega
    · split <;> omega

theorem wave_riding_stage_bounded
    (securityBreach : Bool) (pnl prevPeak : Int) (prevStage : Nat) (prevFloor : Int)
    (prevArmed : Bool) (holdMs hs tp1 tp2 tp3 soft tight stagnant : Nat) (stagMin : Int)
    (hvalid : wave_riding_valid_inputs prevPeak prevFloor prevStage hs tp1 tp2 tp3 soft tight = true) :
    (wave_riding_step securityBreach pnl prevPeak prevStage prevFloor prevArmed holdMs hs
      tp1 tp2 tp3 soft tight stagnant stagMin).nextStage ≤ 3 := by
  have hcases := wave_riding_valid_cases hvalid
  cases securityBreach
  · simp only [wave_riding_step, hvalid, Bool.not_true, Bool.false_eq_true, ite_false]
    split <;> try split <;> try split <;> try split <;> try split <;> try split <;>
      simp_all
    all_goals
      dsimp
      exact (Nat.max_le).mpr ⟨hcases.2.2.2.2.2.2.1,
        wave_riding_reached_stage_le_three pnl tp1 tp2 tp3⟩
  · simp [wave_riding_step, hcases.2.2.2.2.2.2.1]

/-- Pin: neutral tick updates peak/floor and stays unarmed. -/
theorem wave_riding_pin_neutral_hold :
    wave_riding_step false 500 0 0 (-1200) false 60000 1200 1500 3000 4500 1000 500
        3600000 0 =
      { action := 0, reason := 0, nextPeakBps := 500, nextStage := 0,
        nextFloorBps := -500, nextArmed := false } := by
  decide

/-- Pin: crossing TP1 arms the ladder and ratchets the floor. -/
theorem wave_riding_pin_stage_one_promotion :
    wave_riding_step false 1600 0 0 (-1200) false 60000 1200 1500 3000 4500 1000 500
        3600000 0 =
      { action := 0, reason := 0, nextPeakBps := 1600, nextStage := 1,
        nextFloorBps := 600, nextArmed := true } := by
  decide

/-- Pin: hard stop fires at the exact negative cap. -/
theorem wave_riding_pin_hard_stop_exit :
    wave_riding_step false (-1200) 0 0 (-1200) false 60000 1200 1500 3000 4500 1000 500
        3600000 0 =
      { action := 1, reason := 2, nextPeakBps := 0, nextStage := 0,
        nextFloorBps := -1200, nextArmed := false } := by
  decide

/-- Pin: armed position exits on the ratcheted trailing floor. -/
theorem wave_riding_pin_trailing_stop_exit :
    wave_riding_step false 1900 3000 2 2000 true 60000 1200 1500 3000 4500 1000 500
        3600000 0 =
      { action := 1, reason := 3, nextPeakBps := 3000, nextStage := 2,
        nextFloorBps := 2000, nextArmed := true } := by
  decide

/-- Pin: stagnant time stop exits a flat position past the stagnant horizon. -/
theorem wave_riding_pin_stagnant_time_stop_exit :
    wave_riding_step false (-100) 0 0 (-1200) false 3600000 1200 1500 3000 4500 1000 500
        3600000 0 =
      { action := 1, reason := 4, nextPeakBps := 0, nextStage := 0,
        nextFloorBps := -1200, nextArmed := false } := by
  decide

/-- Pin: security breach exits even with an invalid (zero) hard stop cap. -/
theorem wave_riding_pin_security_breach_exits_on_invalid_config :
    wave_riding_step true 99999 50 1 10 true 1 0 0 0 0 1 0 0 0 =
      { action := 1, reason := 1, nextPeakBps := 50, nextStage := 1,
        nextFloorBps := 10, nextArmed := true } := by
  decide


/-! ## Net-EV entry verdict integer kernel laws -/

private theorem net_ev_inputs_known_true_iff (fk ik ck : Bool) :
    net_ev_inputs_known fk ik ck = true ↔ fk = true ∧ ik = true ∧ ck = true := by
  unfold net_ev_inputs_known
  cases fk <;> cases ik <;> cases ck <;> simp

private theorem net_ev_valid_config_true_iff (r : Int) :
    net_ev_valid_config r = true ↔ 0 ≤ r := by
  unfold net_ev_valid_config
  simp only [decide_eq_true_eq]

private theorem net_ev_valid_config_false_of_neg {r : Int} (h : r < 0) :
    net_ev_valid_config r = false := by
  unfold net_ev_valid_config
  have hnot : ¬ (0 ≤ r) := by omega
  exact decide_eq_false hnot

private theorem net_ev_ratio_ok_true_iff (fees cost r : Int) :
    net_ev_ratio_ok fees cost r = true ↔
      r ≤ 0 ∨ (0 < fees ∧ (cost ≤ 0 ∨ cost * r ≤ fees * 10000)) := by
  unfold net_ev_ratio_ok
  by_cases hr : r ≤ 0
  · simp [hr]
  · have hrnot : ¬ (r ≤ 0) := hr
    have hfalse : decide (r ≤ 0) = false := decide_eq_false hrnot
    simp only [hfalse, Bool.false_eq_true, ite_false]
    by_cases hf : 0 < fees
    · have hftrue : decide (0 < fees) = true := decide_eq_true hf
      simp only [hftrue, ite_true]
      by_cases hc : cost ≤ 0
      · simp [hr, hf, hc]
      · simp [hr, hf, hc, decide_eq_true_eq]
    · simp [hr, hf]

private theorem net_ev_verdict_allow_elim
    (fk ik ck : Bool) (fees il cost minNet minRatio : Int)
    (h : (net_ev_verdict fk ik ck fees il cost minNet minRatio).status = 0) :
    fk = true ∧ ik = true ∧ ck = true ∧ 0 ≤ minRatio ∧
      minNet ≤ fees - il - cost ∧ net_ev_ratio_ok fees cost minRatio = true := by
  unfold net_ev_verdict at h
  simp only [net_ev_inputs_known] at h
  by_cases hk : (fk && ik && ck) = true
  · simp only [hk, Bool.not_true, Bool.false_eq_true, ite_false] at h
    by_cases hv : net_ev_valid_config minRatio = true
    · simp only [hv, Bool.not_true, Bool.false_eq_true, ite_false] at h
      have hcfg : 0 ≤ minRatio := (net_ev_valid_config_true_iff minRatio).mp hv
      by_cases hn : fees - il - cost < minNet
      · simp [hn] at h
      · by_cases hr : net_ev_ratio_ok fees cost minRatio = true
        · simp only [hn, hr, Bool.not_true, Bool.false_eq_true, ite_false] at h
          have htriple : fk = true ∧ ik = true ∧ ck = true :=
            (net_ev_inputs_known_true_iff fk ik ck).mp hk
          exact ⟨htriple.1, htriple.2.1, htriple.2.2, hcfg, by omega, hr⟩
        · simp [hn, hr] at h
    · simp [hv] at h
  · simp [hk] at h

private theorem net_ev_verdict_allow_intro
    (fk ik ck : Bool) (fees il cost minNet minRatio : Int)
    (hk : fk = true ∧ ik = true ∧ ck = true) (hcfg : 0 ≤ minRatio)
    (hnet : minNet ≤ fees - il - cost) (hr : net_ev_ratio_ok fees cost minRatio = true) :
    (net_ev_verdict fk ik ck fees il cost minNet minRatio).status = 0 := by
  unfold net_ev_verdict
  simp only [net_ev_inputs_known]
  have hk' : (fk && ik && ck) = true := (net_ev_inputs_known_true_iff fk ik ck).mpr hk
  simp only [hk', Bool.not_true, Bool.false_eq_true, ite_false]
  have hv : net_ev_valid_config minRatio = true := (net_ev_valid_config_true_iff minRatio).mpr hcfg
  simp only [hv]
  have hn : ¬ fees - il - cost < minNet := by omega
  simp only [hn, ite_false]
  simp only [hr, Bool.not_true, Bool.false_eq_true, ite_false]

private theorem net_ev_ratio_ok_monotone_fees
    (f1 f2 c r : Int) (hf : f1 ≤ f2) (hok : net_ev_ratio_ok f1 c r = true) :
    net_ev_ratio_ok f2 c r = true := by
  rw [net_ev_ratio_ok_true_iff] at hok ⊢
  rcases hok with hr | ⟨hfpos, hc | hcross⟩
  · exact Or.inl hr
  · exact Or.inr ⟨by omega, Or.inl hc⟩
  · refine Or.inr ⟨by omega, Or.inr ?_⟩
    have hmul : f1 * 10000 ≤ f2 * 10000 :=
      Int.mul_le_mul_of_nonneg_right hf (by omega)
    exact Int.le_trans hcross hmul

private theorem net_ev_ratio_ok_antitone_cost
    (f c1 c2 r : Int) (hc : c1 ≤ c2) (hok : net_ev_ratio_ok f c2 r = true) :
    net_ev_ratio_ok f c1 r = true := by
  rw [net_ev_ratio_ok_true_iff] at hok ⊢
  by_cases hr : r ≤ 0
  · exact Or.inl hr
  · rcases hok with hr2le | ⟨hfpos, hc2 | hcross⟩
    · exact Or.inl (by omega)
    · exact Or.inr ⟨hfpos, Or.inl (by omega)⟩
    · by_cases hc1 : c1 ≤ 0
      · exact Or.inr ⟨hfpos, Or.inl hc1⟩
      · have hc2pos : 0 < c2 := by omega
        have hrpos : 0 < r := by omega
        have hmul : c1 * r ≤ c2 * r :=
          Int.mul_le_mul_of_nonneg_right hc (by omega)
        exact Or.inr ⟨hfpos, Or.inr (Int.le_trans hmul hcross)⟩

private theorem net_ev_ratio_ok_antitone_ratio
    (f c r1 r2 : Int) (hr : r1 ≤ r2) (hok : net_ev_ratio_ok f c r2 = true) :
    net_ev_ratio_ok f c r1 = true := by
  rw [net_ev_ratio_ok_true_iff] at hok
  rw [net_ev_ratio_ok_true_iff]
  by_cases hr1 : r1 ≤ 0
  · exact Or.inl hr1
  · by_cases hc : c ≤ 0
    · rcases hok with hr2 | ⟨hfpos, _⟩
      · exact Or.inl (by omega)
      · exact Or.inr ⟨hfpos, Or.inl hc⟩
    · have hcpos : 0 < c := by omega
      rcases hok with hr2 | ⟨hfpos, hc2 | hcross⟩
      · exact Or.inl (by omega)
      · omega
      · have hmul : c * r1 ≤ c * r2 :=
          Int.mul_le_mul_of_nonneg_left hr (by omega)
        exact Or.inr ⟨hfpos, Or.inr (Int.le_trans hmul hcross)⟩

theorem net_ev_fail_closed_unknown
    (fk ik ck : Bool) (fees il cost minNet minRatio : Int)
    (h : fk = false ∨ ik = false ∨ ck = false) :
    (net_ev_verdict fk ik ck fees il cost minNet minRatio).status = 2 := by
  unfold net_ev_verdict net_ev_inputs_known
  rcases h with h | h | h <;> simp [h]

theorem net_ev_invalid_config_never_allows
    (fk ik ck : Bool) (fees il cost minNet minRatio : Int) (h : minRatio < 0) :
    (net_ev_verdict fk ik ck fees il cost minNet minRatio).status ≠ 0 := by
  unfold net_ev_verdict net_ev_inputs_known
  have hcfg : net_ev_valid_config minRatio = false := net_ev_valid_config_false_of_neg h
  by_cases hk : (fk && ik && ck) = true
  · simp [hk, hcfg]
  · simp [hk]

theorem net_ev_rejects_negative_ev
    (fk ik ck : Bool) (fees il cost minNet minRatio : Int)
    (hmin : 0 ≤ minNet) (hneg : fees < il + cost) :
    (net_ev_verdict fk ik ck fees il cost minNet minRatio).status ≠ 0 := by
  intro hallow
  have helim := net_ev_verdict_allow_elim fk ik ck fees il cost minNet minRatio hallow
  omega

theorem net_ev_monotone_in_fees
    (fk ik ck : Bool) (f1 f2 il cost minNet minRatio : Int) (hf : f1 ≤ f2)
    (hallow : (net_ev_verdict fk ik ck f1 il cost minNet minRatio).status = 0) :
    (net_ev_verdict fk ik ck f2 il cost minNet minRatio).status = 0 := by
  rcases net_ev_verdict_allow_elim fk ik ck f1 il cost minNet minRatio hallow with
    ⟨hfk, hik, hck, hcfg, hnet, hratio⟩
  refine net_ev_verdict_allow_intro fk ik ck f2 il cost minNet minRatio
    ⟨hfk, hik, hck⟩ hcfg (by omega) ?_
  exact net_ev_ratio_ok_monotone_fees f1 f2 cost minRatio hf hratio

theorem net_ev_antitone_in_il
    (fk ik ck : Bool) (fees il1 il2 cost minNet minRatio : Int) (hil : il1 ≤ il2)
    (hallow : (net_ev_verdict fk ik ck fees il2 cost minNet minRatio).status = 0) :
    (net_ev_verdict fk ik ck fees il1 cost minNet minRatio).status = 0 := by
  rcases net_ev_verdict_allow_elim fk ik ck fees il2 cost minNet minRatio hallow with
    ⟨hfk, hik, hck, hcfg, hnet, hratio⟩
  refine net_ev_verdict_allow_intro fk ik ck fees il1 cost minNet minRatio
    ⟨hfk, hik, hck⟩ hcfg (by omega) hratio

theorem net_ev_antitone_in_cost
    (fk ik ck : Bool) (fees il c1 c2 minNet minRatio : Int) (hc : c1 ≤ c2)
    (hallow : (net_ev_verdict fk ik ck fees il c2 minNet minRatio).status = 0) :
    (net_ev_verdict fk ik ck fees il c1 minNet minRatio).status = 0 := by
  rcases net_ev_verdict_allow_elim fk ik ck fees il c2 minNet minRatio hallow with
    ⟨hfk, hik, hck, hcfg, hnet, hratio⟩
  refine net_ev_verdict_allow_intro fk ik ck fees il c1 minNet minRatio
    ⟨hfk, hik, hck⟩ hcfg (by omega) ?_
  exact net_ev_ratio_ok_antitone_cost fees c1 c2 minRatio hc hratio

theorem net_ev_monotone_in_min_net
    (fk ik ck : Bool) (fees il cost minNet1 minNet2 minRatio : Int)
    (hle : minNet1 ≤ minNet2)
    (hallow : (net_ev_verdict fk ik ck fees il cost minNet2 minRatio).status = 0) :
    (net_ev_verdict fk ik ck fees il cost minNet1 minRatio).status = 0 := by
  rcases net_ev_verdict_allow_elim fk ik ck fees il cost minNet2 minRatio hallow with
    ⟨hfk, hik, hck, hcfg, hnet, hratio⟩
  refine net_ev_verdict_allow_intro fk ik ck fees il cost minNet1 minRatio
    ⟨hfk, hik, hck⟩ hcfg (by omega) hratio

theorem net_ev_monotone_in_min_ratio
    (fk ik ck : Bool) (fees il cost minNet r1 r2 : Int) (hr1 : 0 ≤ r1) (hle : r1 ≤ r2)
    (hallow : (net_ev_verdict fk ik ck fees il cost minNet r2).status = 0) :
    (net_ev_verdict fk ik ck fees il cost minNet r1).status = 0 := by
  rcases net_ev_verdict_allow_elim fk ik ck fees il cost minNet r2 hallow with
    ⟨hfk, hik, hck, hcfg, hnet, hratio⟩
  refine net_ev_verdict_allow_intro fk ik ck fees il cost minNet r1
    ⟨hfk, hik, hck⟩ hr1 hnet ?_
  exact net_ev_ratio_ok_antitone_ratio fees cost r1 r2 hle hratio

/-- Unknown inputs always return the `unknown-ev` shape with no net-EV value. -/
theorem net_ev_unknown_result_shape
    (fk ik ck : Bool) (fees il cost minNet minRatio : Int)
    (h : fk = false ∨ ik = false ∨ ck = false) :
    (net_ev_verdict fk ik ck fees il cost minNet minRatio).status = 2 ∧
    (net_ev_verdict fk ik ck fees il cost minNet minRatio).reason = 1 ∧
    (net_ev_verdict fk ik ck fees il cost minNet minRatio).netEvMicro = none := by
  unfold net_ev_verdict net_ev_inputs_known
  rcases h with h | h | h <;> simp [h]

/-- Invalid ratio config returns reject/invalid-config with the known net EV. -/
theorem net_ev_invalid_config_result_shape
    (fees il cost minNet minRatio : Int) (hneg : minRatio < 0) :
    (net_ev_verdict true true true fees il cost minNet minRatio).status = 1 ∧
    (net_ev_verdict true true true fees il cost minNet minRatio).reason = 4 ∧
    (net_ev_verdict true true true fees il cost minNet minRatio).netEvMicro =
      some (fees - il - cost) := by
  unfold net_ev_verdict net_ev_inputs_known
  have hcfg : net_ev_valid_config minRatio = false := net_ev_valid_config_false_of_neg hneg
  simp [hcfg]

/-- Allow never happens below the net-EV floor. -/
theorem net_ev_allow_requires_min_net
    (fk ik ck : Bool) (fees il cost minNet minRatio : Int)
    (hallow : (net_ev_verdict fk ik ck fees il cost minNet minRatio).status = 0) :
    minNet ≤ fees - il - cost :=
  (net_ev_verdict_allow_elim fk ik ck fees il cost minNet minRatio hallow).2.2.2.2.1

/-- A non-positive ratio floor disables the fee/cost ratio leg. -/
theorem net_ev_ratio_ok_when_floor_disabled
    (fees cost r : Int) (hr : r ≤ 0) :
    net_ev_ratio_ok fees cost r = true := by
  rw [net_ev_ratio_ok_true_iff]
  exact Or.inl hr

/-- Zero cost with positive fees passes the strict ratio leg (infinite ratio). -/
theorem net_ev_ratio_ok_zero_cost_positive_fees
    (fees r : Int) (hfees : 0 < fees) :
    net_ev_ratio_ok fees 0 r = true := by
  rw [net_ev_ratio_ok_true_iff]
  exact Or.inr ⟨hfees, Or.inl (by omega)⟩

/-- Zero cost with zero fees fails the strict ratio leg (fail-closed). -/
theorem net_ev_ratio_zero_cost_zero_fees_fails
    (r : Int) (hr : 0 < r) :
    net_ev_ratio_ok 0 0 r = false := by
  have hnot : ¬ (net_ev_ratio_ok 0 0 r = true) := by
    rw [net_ev_ratio_ok_true_iff]
    omega
  cases h : net_ev_ratio_ok 0 0 r <;> simp_all

/-- Raising `min_net_micro` never turns a reject verdict into an allow. -/
theorem net_ev_raise_min_net_never_allow
    (fk ik ck : Bool) (fees il cost minNet1 minNet2 minRatio : Int)
    (hle : minNet1 ≤ minNet2)
    (hreject : (net_ev_verdict fk ik ck fees il cost minNet1 minRatio).status = 1) :
    (net_ev_verdict fk ik ck fees il cost minNet2 minRatio).status ≠ 0 := by
  intro hallow2
  have hallow1 := net_ev_monotone_in_min_net fk ik ck fees il cost minNet1 minNet2
    minRatio hle hallow2
  omega

/-- Raising `min_fee_to_cost_ratio_bps` never turns a reject verdict into an
allow (for a valid non-negative starting floor). -/
theorem net_ev_raise_min_ratio_never_allow
    (fk ik ck : Bool) (fees il cost minNet r1 r2 : Int) (hr1 : 0 ≤ r1) (hle : r1 ≤ r2)
    (hreject : (net_ev_verdict fk ik ck fees il cost minNet r1).status = 1) :
    (net_ev_verdict fk ik ck fees il cost minNet r2).status ≠ 0 := by
  intro hallow2
  have hallow1 := net_ev_monotone_in_min_ratio fk ik ck fees il cost minNet r1 r2
    hr1 hle hallow2
  omega

/-- Pin: allow verdict when net EV clears the floor and fee/cost clears 1.5x. -/
theorem net_ev_pin_allow :
    net_ev_verdict true true true 1000000 200000 300000 400000 15000 =
      { status := 0, reason := 0, netEvMicro := some 500000 } := by
  decide

/-- Pin: net-EV floor reject (0.10 < 0.40 floor). -/
theorem net_ev_pin_net_floor_reject :
    net_ev_verdict true true true 1000000 600000 300000 400000 15000 =
      { status := 1, reason := 2, netEvMicro := some 100000 } := by
  decide

/-- Pin: fee/cost ratio reject (4/3 < 1.5x) with net EV at the floor. -/
theorem net_ev_pin_ratio_reject :
    net_ev_verdict true true true 400000 100000 300000 0 15000 =
      { status := 1, reason := 3, netEvMicro := some 0 } := by
  decide

/-- Pin: exact ratio boundary equality passes (`300000 / 200000 = 1.5`). -/
theorem net_ev_pin_exact_ratio_boundary_allow :
    net_ev_verdict true true true 300000 100000 200000 0 15000 =
      { status := 0, reason := 0, netEvMicro := some 0 } := by
  decide

/-- Pin: one micro-USD short of the ratio boundary rejects. -/
theorem net_ev_pin_one_micro_short_ratio_reject :
    net_ev_verdict true true true 299999 99999 200000 0 15000 =
      { status := 1, reason := 3, netEvMicro := some 0 } := by
  decide

/-- Pin: zero cost with positive fees passes the ratio leg. -/
theorem net_ev_pin_zero_cost_positive_fees_allow :
    net_ev_verdict true true true 500000 0 0 0 15000 =
      { status := 0, reason := 0, netEvMicro := some 500000 } := by
  decide

/-- Pin: zero cost with zero fees fails closed on a positive ratio floor. -/
theorem net_ev_pin_zero_cost_zero_fees_reject :
    net_ev_verdict true true true 0 0 0 0 15000 =
      { status := 1, reason := 3, netEvMicro := some 0 } := by
  decide

/-- Pin: non-positive ratio floor disables the ratio leg and allows zero cost/fees. -/
theorem net_ev_pin_ratio_disabled_allow :
    net_ev_verdict true true true 0 0 0 0 0 =
      { status := 0, reason := 0, netEvMicro := some 0 } := by
  decide

/-- Pin: negative net EV rejects on the floor when `minNet >= 0`. -/
theorem net_ev_pin_negative_ev_reject :
    net_ev_verdict true true true 100 200 50 0 0 =
      { status := 1, reason := 2, netEvMicro := some (-150) } := by
  decide

/-- Pin: unknown inputs fail closed (`unknown-ev`). -/
theorem net_ev_pin_unknown_inputs :
    net_ev_verdict false true true 1000000 0 0 0 0 =
      { status := 2, reason := 1, netEvMicro := none } := by
  decide

/-- Pin: negative ratio config rejects without allowing. -/
theorem net_ev_pin_invalid_config_reject :
    net_ev_verdict true true true 1000000 0 0 0 (-1) =
      { status := 1, reason := 4, netEvMicro := some 1000000 } := by
  decide

/-! ## Guarded sub-dust burn eligibility (`ata_dust_burn_verdict`)

The strict safety promise of `engine/ata-dust-burn.ts`: a disabled flag, an
unknown valuation, a major/stable mint, a frozen account, an uninspected or
ineligible Token-2022 mint, an open position, an active settlement, a pending fee
conversion, unknown (non-bot) provenance, or either dust ceiling being exceeded
can NEVER be marked burnable. Only the all-guards-hold pin returns 0. -/

theorem ata_dust_burn_disabled_never_allows :
    ∀ (valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_major is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed : Bool),
      ata_dust_burn_verdict false valuation_known dust max_dust usd max_usd
        is_major is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed ≠ 0 := by
  intro valuation_known dust max_dust usd max_usd is_major is_frozen token2022_safe
    in_open_position in_active_settlement in_pending_fee_conversion is_bot_managed
  unfold ata_dust_burn_verdict
  simp

theorem ata_dust_burn_unknown_valuation_never_allows :
    ∀ (enabled : Bool) (dust max_dust usd max_usd : Nat)
      (is_major is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed : Bool),
      ata_dust_burn_verdict enabled false dust max_dust usd max_usd
        is_major is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed ≠ 0 := by
  intro enabled dust max_dust usd max_usd is_major is_frozen token2022_safe
    in_open_position in_active_settlement in_pending_fee_conversion is_bot_managed
  cases enabled <;> unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_major_never_allows :
    ∀ (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed : Bool),
      ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
        true is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed ≠ 0 := by
  intro enabled valuation_known dust max_dust usd max_usd is_frozen token2022_safe
    in_open_position in_active_settlement in_pending_fee_conversion is_bot_managed
  cases enabled <;> cases valuation_known <;> unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_frozen_never_allows :
    ∀ (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_major token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed : Bool),
      ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
        is_major true token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed ≠ 0 := by
  intro enabled valuation_known dust max_dust usd max_usd is_major token2022_safe
    in_open_position in_active_settlement in_pending_fee_conversion is_bot_managed
  cases enabled <;> cases valuation_known <;> cases is_major <;>
    unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_token2022_ineligible_never_allows :
    ∀ (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_major is_frozen in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed : Bool),
      ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
        is_major is_frozen false in_open_position in_active_settlement
        in_pending_fee_conversion is_bot_managed ≠ 0 := by
  intro enabled valuation_known dust max_dust usd max_usd is_major is_frozen
    in_open_position in_active_settlement in_pending_fee_conversion is_bot_managed
  cases enabled <;> cases valuation_known <;> cases is_major <;> cases is_frozen <;>
    unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_open_position_never_allows :
    ∀ (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_major is_frozen token2022_safe in_active_settlement
        in_pending_fee_conversion is_bot_managed : Bool),
      ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
        is_major is_frozen token2022_safe true in_active_settlement
        in_pending_fee_conversion is_bot_managed ≠ 0 := by
  intro enabled valuation_known dust max_dust usd max_usd is_major is_frozen
    token2022_safe in_active_settlement in_pending_fee_conversion is_bot_managed
  cases enabled <;> cases valuation_known <;> cases is_major <;> cases is_frozen <;>
    cases token2022_safe <;> unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_active_settlement_never_allows :
    ∀ (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_major is_frozen token2022_safe in_open_position
        in_pending_fee_conversion is_bot_managed : Bool),
      ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
        is_major is_frozen token2022_safe in_open_position true
        in_pending_fee_conversion is_bot_managed ≠ 0 := by
  intro enabled valuation_known dust max_dust usd max_usd is_major is_frozen
    token2022_safe in_open_position in_pending_fee_conversion is_bot_managed
  cases enabled <;> cases valuation_known <;> cases is_major <;> cases is_frozen <;>
    cases token2022_safe <;> cases in_open_position <;>
    unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_pending_fee_conversion_never_allows :
    ∀ (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_major is_frozen token2022_safe in_open_position in_active_settlement
        is_bot_managed : Bool),
      ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
        is_major is_frozen token2022_safe in_open_position in_active_settlement
        true is_bot_managed ≠ 0 := by
  intro enabled valuation_known dust max_dust usd max_usd is_major is_frozen
    token2022_safe in_open_position in_active_settlement is_bot_managed
  cases enabled <;> cases valuation_known <;> cases is_major <;> cases is_frozen <;>
    cases token2022_safe <;> cases in_open_position <;> cases in_active_settlement <;>
    unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_non_bot_never_allows :
    ∀ (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
      (is_major is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion : Bool),
      ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
        is_major is_frozen token2022_safe in_open_position in_active_settlement
        in_pending_fee_conversion false ≠ 0 := by
  intro enabled valuation_known dust max_dust usd max_usd is_major is_frozen
    token2022_safe in_open_position in_active_settlement in_pending_fee_conversion
  cases enabled <;> cases valuation_known <;> cases is_major <;> cases is_frozen <;>
    cases token2022_safe <;> cases in_open_position <;> cases in_active_settlement <;>
    cases in_pending_fee_conversion <;> unfold ata_dust_burn_verdict <;> simp

theorem ata_dust_burn_above_sol_ceiling_never_allows
    (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
    (is_major is_frozen token2022_safe in_open_position in_active_settlement
      in_pending_fee_conversion is_bot_managed : Bool)
    (h : max_dust < dust) :
    ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
      is_major is_frozen token2022_safe in_open_position in_active_settlement
      in_pending_fee_conversion is_bot_managed ≠ 0 := by
  unfold ata_dust_burn_verdict
  repeat' split
  all_goals simp_all

theorem ata_dust_burn_above_usd_ceiling_never_allows
    (enabled valuation_known : Bool) (dust max_dust usd max_usd : Nat)
    (is_major is_frozen token2022_safe in_open_position in_active_settlement
      in_pending_fee_conversion is_bot_managed : Bool)
    (hsol : ¬ dust > max_dust) (h : max_usd < usd) :
    ata_dust_burn_verdict enabled valuation_known dust max_dust usd max_usd
      is_major is_frozen token2022_safe in_open_position in_active_settlement
      in_pending_fee_conversion is_bot_managed ≠ 0 := by
  unfold ata_dust_burn_verdict
  repeat' split
  all_goals simp_all

theorem ata_dust_burn_all_guards_allow :
    ata_dust_burn_verdict true true 500000 500000 30000 30000
      false false true false false false true = 0 := by
  decide

theorem ata_dust_burn_sol_ceiling_pin_refuses :
    ata_dust_burn_verdict true true 500001 500000 0 30000
      false false true false false false true = 10 := by
  decide

theorem ata_dust_burn_usd_ceiling_pin_refuses :
    ata_dust_burn_verdict true true 0 500000 30001 30000
      false false true false false false true = 11 := by
  decide

/-! ## Auto-learning dev-blocklist on confirmed rug (Wave B) -/

/-- The master switch is sovereign: with auto-learn off the kernel never
quarantines any deployer. -/
theorem dev_blocklist_disabled_never_quarantines :
    ∀ (confirmed_rug deployer_known manually_allowlisted is_major_or_system : Bool),
      dev_blocklist_quarantines false confirmed_rug deployer_known manually_allowlisted
        is_major_or_system = false := by
  intro confirmed_rug deployer_known manually_allowlisted is_major_or_system
  simp [dev_blocklist_quarantines]

/-- Only a CONFIRMED rug can quarantine: an unconfirmed report never blocks. -/
theorem dev_blocklist_unconfirmed_never_quarantines :
    ∀ (enabled deployer_known manually_allowlisted is_major_or_system : Bool),
      dev_blocklist_quarantines enabled false deployer_known manually_allowlisted
        is_major_or_system = false := by
  intro enabled deployer_known manually_allowlisted is_major_or_system
  simp [dev_blocklist_quarantines]

/-- An unknown deployer (no mint authority, e.g. renounced) is never
quarantined: the kernel has no address to attribute the rug to. -/
theorem dev_blocklist_unknown_deployer_never_quarantines :
    ∀ (enabled confirmed_rug manually_allowlisted is_major_or_system : Bool),
      dev_blocklist_quarantines enabled confirmed_rug false manually_allowlisted
        is_major_or_system = false := by
  intro enabled confirmed_rug manually_allowlisted is_major_or_system
  simp [dev_blocklist_quarantines]

/-- A manual allowlist entry always wins over an otherwise-quarantining
observation. -/
theorem dev_blocklist_allowlisted_never_quarantines :
    ∀ (enabled confirmed_rug deployer_known is_major_or_system : Bool),
      dev_blocklist_quarantines enabled confirmed_rug deployer_known true
        is_major_or_system = false := by
  intro enabled confirmed_rug deployer_known is_major_or_system
  simp [dev_blocklist_quarantines]

/-- Major/system addresses are never quarantined, even on a confirmed rug. -/
theorem dev_blocklist_major_or_system_never_quarantines :
    ∀ (enabled confirmed_rug deployer_known manually_allowlisted : Bool),
      dev_blocklist_quarantines enabled confirmed_rug deployer_known manually_allowlisted
        true = false := by
  intro enabled confirmed_rug deployer_known manually_allowlisted
  simp [dev_blocklist_quarantines]

/-- TTL monotonicity: every quarantining verdict persists an expiry at least
`now_ms + ttl_ms`, so a short TTL can never expire a fresh rug instantly. -/
theorem dev_blocklist_ttl_monotone :
    ∀ (enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system : Bool)
      (now_ms ttl_ms existing : Nat),
      dev_blocklist_quarantines enabled confirmed_rug deployer_known manually_allowlisted
        is_major_or_system = true →
      now_ms + ttl_ms ≤
        dev_blocklist_new_expiry enabled confirmed_rug deployer_known manually_allowlisted
          is_major_or_system now_ms ttl_ms existing := by
  intro enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system
    now_ms ttl_ms existing h
  simp [dev_blocklist_new_expiry, h, Nat.le_max_right]

/-- A re-learn never shortens a longer existing quarantine. -/
theorem dev_blocklist_never_shortens_existing :
    ∀ (enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system : Bool)
      (now_ms ttl_ms existing : Nat),
      existing ≤
        dev_blocklist_new_expiry enabled confirmed_rug deployer_known manually_allowlisted
          is_major_or_system now_ms ttl_ms existing := by
  intro enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system
    now_ms ttl_ms existing
  by_cases h : dev_blocklist_quarantines enabled confirmed_rug deployer_known
      manually_allowlisted is_major_or_system
  · simp [dev_blocklist_new_expiry, h, Nat.le_max_left]
  · simp [dev_blocklist_new_expiry, h]

/-- A skipped verdict leaves the existing expiry unchanged. -/
theorem dev_blocklist_skip_preserves_existing :
    ∀ (enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system : Bool)
      (now_ms ttl_ms existing : Nat),
      dev_blocklist_quarantines enabled confirmed_rug deployer_known manually_allowlisted
        is_major_or_system = false →
      dev_blocklist_new_expiry enabled confirmed_rug deployer_known manually_allowlisted
        is_major_or_system now_ms ttl_ms existing = existing := by
  intro enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system
    now_ms ttl_ms existing h
  simp [dev_blocklist_new_expiry, h]

/-- Pin: an enabled confirmed rug with a known, non-allowlisted, non-major
deployer quarantines. -/
theorem dev_blocklist_pin_quarantine :
    dev_blocklist_quarantines true true true false false = true := by decide

/-- Pin: disabled auto-learn is inert. -/
theorem dev_blocklist_pin_disabled :
    dev_blocklist_quarantines false true true false false = false := by decide

/-- Pin: expiry is `now + ttl` when that exceeds the existing row. -/
theorem dev_blocklist_pin_expiry_extends :
    dev_blocklist_new_expiry true true true false false 1_000_000 604_800_000 0 =
      605_800_000 := by decide

/-- Pin: a longer existing quarantine is preserved on re-learn. -/
theorem dev_blocklist_pin_expiry_keeps_longer :
    dev_blocklist_new_expiry true true true false false 1_000_000 604_800_000 900_000_000 =
      900_000_000 := by decide

/-! ## LP risk-budget + fractional-Kelly sizing laws (`risk_budget_kelly`) -/

private theorem kelly_clamp_bps_le_max (value min_scale max_scale : Nat) :
    kelly_clamp_bps value min_scale max_scale ≤ max_scale := by
  unfold kelly_clamp_bps
  exact Nat.min_le_right _ _

theorem kelly_min_scale_bps_le_10000 (min_scale_bps : Nat) :
    kelly_min_scale_bps min_scale_bps ≤ 10000 := by
  unfold kelly_min_scale_bps
  exact Nat.min_le_right _ _

theorem kelly_max_scale_bps_le_10000 (min_scale_bps max_scale_bps : Nat) :
    kelly_max_scale_bps min_scale_bps max_scale_bps ≤ 10000 := by
  unfold kelly_max_scale_bps
  exact Nat.min_le_right _ _

theorem kelly_max_scale_bps_ge_min_scale (min_scale_bps max_scale_bps : Nat) :
    kelly_min_scale_bps min_scale_bps ≤
      kelly_max_scale_bps min_scale_bps max_scale_bps := by
  unfold kelly_max_scale_bps
  exact Nat.le_min.mpr ⟨Nat.le_max_right _ _, kelly_min_scale_bps_le_10000 _⟩

/-- The shrink-only invariant: the Kelly throttle never exceeds 1.0 (10000
bps), whatever the ledger statistics, fraction, scales or sample count say. -/
theorem kelly_multiplier_bps_bounded
    (win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat) :
    kelly_multiplier_bps win_bps win_return_bps loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps ≤ 10000 := by
  unfold kelly_multiplier_bps
  dsimp only
  split
  · exact Nat.le_refl 10000
  · split
    · split
      · split
        · exact kelly_max_scale_bps_le_10000 _ _
        · exact kelly_min_scale_bps_le_10000 _
      · split
        · exact kelly_min_scale_bps_le_10000 _
        · exact kelly_max_scale_bps_le_10000 _ _
    · split
      · exact kelly_min_scale_bps_le_10000 _
      · split
        · exact kelly_min_scale_bps_le_10000 _
        · exact Nat.le_trans (kelly_clamp_bps_le_max _ _ _)
            (kelly_max_scale_bps_le_10000 _ _)

/-- Below the minimum sample threshold the throttle is a no-op: multiplier
10000, never larger, and the ticket keeps its byte-identical size. -/
theorem kelly_multiplier_bps_insufficient_sample
    (win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat)
    (h : sample_count < min_samples) :
    kelly_multiplier_bps win_bps win_return_bps loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps = 10000 := by
  unfold kelly_multiplier_bps
  simp [h]

/-- A measured non-positive edge throttles to the clamped minimum scale (never
above the 10000 ceiling). -/
theorem kelly_multiplier_bps_nonpositive_edge
    (win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat)
    (hmin : min_samples ≠ 0) (hsc : ¬ sample_count < min_samples)
    (hloss : loss_return_bps ≠ 0) (hwinret : win_return_bps ≠ 0)
    (hedge : kelly_edge_positive (min win_bps 10000) win_return_bps
      loss_return_bps = false) :
    kelly_multiplier_bps win_bps win_return_bps loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps = kelly_min_scale_bps min_scale_bps := by
  unfold kelly_multiplier_bps
  simp [hmin, hsc, hloss, hwinret, hedge]

/-- No losing sample is an unbounded positive edge and caps at the max scale;
with a zero win rate the edge is negative and throttles to the min scale. -/
theorem kelly_multiplier_bps_no_losses
    (win_bps win_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat)
    (hmin : min_samples ≠ 0) (hsc : ¬ sample_count < min_samples)
    (hwin : 5000 < min win_bps 10000) :
    kelly_multiplier_bps win_bps win_return_bps 0 fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps =
        kelly_max_scale_bps min_scale_bps max_scale_bps := by
  unfold kelly_multiplier_bps
  have hwin_ne : min win_bps 10000 ≠ 0 := by omega
  by_cases hw : win_return_bps = 0
  · simp [hmin, hsc, hw, hwin]
  · simp [hmin, hsc, hw, hwin_ne]

theorem kelly_multiplier_bps_no_wins
    (win_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat)
    (hmin : min_samples ≠ 0) (hsc : ¬ sample_count < min_samples)
    (hloss : loss_return_bps ≠ 0) :
    kelly_multiplier_bps win_bps 0 loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps = kelly_min_scale_bps min_scale_bps := by
  unfold kelly_multiplier_bps
  simp [hmin, hsc, hloss]

/-- Both return legs unmeasured: the edge sign is `2p − 1`, so a win rate
above 50% caps at the max scale and a win rate at or below 50% throttles to the
min scale — never NaN and never above 10000 bps. -/
theorem kelly_multiplier_bps_zero_legs
    (win_bps fraction_bps sample_count min_samples min_scale_bps max_scale_bps : Nat)
    (hmin : min_samples ≠ 0) (hsc : ¬ sample_count < min_samples) :
    kelly_multiplier_bps win_bps 0 0 fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps =
        if 5000 < min win_bps 10000 then
          kelly_max_scale_bps min_scale_bps max_scale_bps
        else kelly_min_scale_bps min_scale_bps := by
  unfold kelly_multiplier_bps
  simp [hmin, hsc]

/-- The risk-budget cap reports the static ceiling when the knob is disabled
(0 risk budget or unknown stop), never a fabricated size. -/
theorem risk_budget_size_micro_disabled
    (equity_micro static_ceiling_micro risk_bps stop_bps cost_bps overhead_micro : Nat)
    (h : risk_bps = 0 ∨ stop_bps = 0) :
    risk_budget_size_micro equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
      overhead_micro = static_ceiling_micro := by
  unfold risk_budget_size_micro
  cases h with
  | inl h => simp [h]
  | inr h => simp [h]

/-- An enabled risk budget never sizes above equity. -/
theorem risk_budget_size_micro_le_equity
    (equity_micro static_ceiling_micro risk_bps stop_bps cost_bps overhead_micro : Nat)
    (hrisk : risk_bps ≠ 0) (hstop : stop_bps ≠ 0) :
    risk_budget_size_micro equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
      overhead_micro ≤ equity_micro := by
  unfold risk_budget_size_micro
  have hcond : (decide (risk_bps = 0) || decide (stop_bps = 0)) = false := by
    simp [hrisk, hstop]
  rw [if_neg (by rw [hcond]; decide)]
  dsimp only
  split
  · exact Nat.zero_le _
  · exact Nat.min_le_left _ _

/-- A tighter static ceiling never produces a larger risk-budget size. -/
theorem risk_budget_size_micro_monotone_static
    (equity_micro static₁ static₂ risk_bps stop_bps cost_bps overhead_micro : Nat)
    (h : static₁ ≤ static₂) :
    risk_budget_size_micro equity_micro static₁ risk_bps stop_bps cost_bps overhead_micro ≤
      risk_budget_size_micro equity_micro static₂ risk_bps stop_bps cost_bps overhead_micro := by
  unfold risk_budget_size_micro
  by_cases hcond : (decide (risk_bps = 0) || decide (stop_bps = 0)) = true
  · simp [hcond, h]
  · simp [hcond]

private theorem lp_mul_div_10000_le_self (a b : Nat) (hb : b ≤ 10000) :
    (a * b) / 10000 ≤ a := by
  have hmul : a * b ≤ a * 10000 := Nat.mul_le_mul_left a hb
  have hdiv : (a * b) / 10000 ≤ (a * 10000) / 10000 := Nat.div_le_div_right hmul
  have hright : (a * 10000) / 10000 = a := by
    rw [Nat.mul_comm a 10000]
    exact Nat.mul_div_cancel_left a (by decide : 0 < 10000)
  omega

/-- The hard-ceiling invariant: the final size never exceeds the caller's
static ticket ceiling — the risk budget and Kelly throttle can only shrink. -/
theorem risk_budget_kelly_final_le_static
    (equity_micro static_ceiling_micro risk_bps stop_bps cost_bps overhead_micro
      win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat) :
    (risk_budget_kelly equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
      overhead_micro win_bps win_return_bps loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps).finalSizeMicroUsd ≤ static_ceiling_micro := by
  unfold risk_budget_kelly
  have hbase : min static_ceiling_micro
      (risk_budget_size_micro equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
        overhead_micro) ≤ static_ceiling_micro := Nat.min_le_left _ _
  have hmult :=
    kelly_multiplier_bps_bounded win_bps win_return_bps loss_return_bps fraction_bps
      sample_count min_samples min_scale_bps max_scale_bps
  exact Nat.le_trans (lp_mul_div_10000_le_self _ _ hmult) hbase

/-- The final size never exceeds the reported risk-budget size either: the
Kelly throttle is the only factor between them and it never amplifies. -/
theorem risk_budget_kelly_final_le_risk
    (equity_micro static_ceiling_micro risk_bps stop_bps cost_bps overhead_micro
      win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat) :
    (risk_budget_kelly equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
      overhead_micro win_bps win_return_bps loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps).finalSizeMicroUsd ≤
      (risk_budget_kelly equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
        overhead_micro win_bps win_return_bps loss_return_bps fraction_bps sample_count
        min_samples min_scale_bps max_scale_bps).riskBudgetSizeMicroUsd := by
  unfold risk_budget_kelly
  have hmult :=
    kelly_multiplier_bps_bounded win_bps win_return_bps loss_return_bps fraction_bps
      sample_count min_samples min_scale_bps max_scale_bps
  exact Nat.le_trans (lp_mul_div_10000_le_self _ _ hmult) (Nat.min_le_right _ _)

/-- Monotonicity: a tighter static ceiling never produces a larger final size. -/
theorem risk_budget_kelly_monotone_static
    (equity_micro static₁ static₂ risk_bps stop_bps cost_bps overhead_micro
      win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat)
    (h : static₁ ≤ static₂) :
    (risk_budget_kelly equity_micro static₁ risk_bps stop_bps cost_bps overhead_micro
      win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps).finalSizeMicroUsd ≤
      (risk_budget_kelly equity_micro static₂ risk_bps stop_bps cost_bps overhead_micro
        win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
        min_scale_bps max_scale_bps).finalSizeMicroUsd := by
  unfold risk_budget_kelly
  have hrisk :=
    risk_budget_size_micro_monotone_static equity_micro static₁ static₂ risk_bps stop_bps
      cost_bps overhead_micro h
  exact Nat.div_le_div_right
    (Nat.mul_le_mul_right _ (min_le_min_of_le static₁ static₂ _ _ h hrisk))

/-- The insufficient-sample path is a byte-identical no-op: final size equals
the static-ceiling-capped base size at multiplier 10000. -/
theorem risk_budget_kelly_insufficient_sample_noop
    (equity_micro static_ceiling_micro risk_bps stop_bps cost_bps overhead_micro
      win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat)
    (h : sample_count < min_samples) :
    (risk_budget_kelly equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
      overhead_micro win_bps win_return_bps loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps).kellyMultiplierBps = 10000 ∧
      (risk_budget_kelly equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
        overhead_micro win_bps win_return_bps loss_return_bps fraction_bps sample_count
        min_samples min_scale_bps max_scale_bps).finalSizeMicroUsd =
        min static_ceiling_micro
          (risk_budget_size_micro equity_micro static_ceiling_micro risk_bps stop_bps
            cost_bps overhead_micro) := by
  unfold risk_budget_kelly
  have hmult := kelly_multiplier_bps_insufficient_sample win_bps win_return_bps
    loss_return_bps fraction_bps sample_count min_samples min_scale_bps max_scale_bps h
  simp [hmult]

/-- Pins: the memecoincourse checkpoints and the cold/positive edge branches. -/
theorem risk_budget_kelly_pins :
    (risk_budget_kelly 1_000_000_000 500_000_000 200 600 200 0 0 0 0 2500 0 20 2500
      10000).riskBudgetSizeMicroUsd = 250_000_000 ∧
    (risk_budget_kelly 1_000_000_000 500_000_000 200 600 200 0 6000 1000 600 2500 50 20
      2500 10000).kellyMultiplierBps = 10000 ∧
    (risk_budget_kelly 1_000_000_000 500_000_000 200 600 200 0 4000 500 1000 2500 50 20
      2500 10000).kellyMultiplierBps = 2500 ∧
    (risk_budget_kelly 1_000_000_000 500_000_000 200 600 200 0 6000 1000 600 2500 19 20
      2500 10000).kellyMultiplierBps = 10000 ∧
    (risk_budget_kelly 1_000_000_000 500_000_000 200 600 200 0 4000 500 1000 2500 50 20
      2500 10000).finalSizeMicroUsd = 62_500_000 ∧
    (risk_budget_kelly 1_000_000_000 100_000_000 200 600 200 0 6000 1000 600 2500 50 20
      2500 10000).finalSizeMicroUsd = 100_000_000 ∧
    (risk_budget_kelly 1_000_000_000 500_000_000 0 600 200 0 6000 1000 600 2500 50 20
      2500 10000).riskBudgetSizeMicroUsd = 500_000_000 := by
  decide

/-- Pin: a wider stop (same risk budget) never sizes larger, matching the
float calculator's monotone direction. -/
theorem risk_budget_kelly_pin_wider_stop_shrinks :
    (risk_budget_kelly 1_000_000_000 500_000_000 200 1200 200 0 0 0 0 2500 0 20 2500
      10000).riskBudgetSizeMicroUsd <
      (risk_budget_kelly 1_000_000_000 500_000_000 200 600 200 0 0 0 0 2500 0 20 2500
        10000).riskBudgetSizeMicroUsd := by
  decide
