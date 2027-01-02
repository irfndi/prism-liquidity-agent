/-!
# Kernels: pure strategy/risk/gate math ported from `engine/strategy-service.ts`
(clampThreshold, nudgeThreshold, evolveThresholds, computeFeeIlRatio) and
`engine/program.ts` (feeIlHardFloorReason, driftHardFloorReason,
evaluateCandidateGates, fee/IL EXIT, paper accrual guard).

Lean port of the former Bend kernels (`native/bend/kernels.bend`, retired in
the Lean migration). Fixed-point Nat encoding carries over unchanged: every
ratio/threshold is an integer in hundredths (1.00 = 100), division floors,
subtraction saturates. Lean's `Nat` division by zero is 0 and subtraction
saturates, matching the Bend semantics the laws were proved against — so the
TS↔kernel parity vectors are unchanged; only the prover changed.
-/

/-- clampThreshold (finite case; callers pass only measured values). -/
def clamp_thr (x lo hi : Nat) : Nat := min (max x lo) hi

/-- Nat.cmp equivalent (Lean core has no `Nat.cmp`). -/
def natCmp (a b : Nat) : Ordering :=
  if a < b then .lt else if b < a then .gt else .eq

/-- nudgeThreshold branch on the computed order (helper matching on its parameter). -/
def nudge_go (cur tgt cap : Nat) (ord : Ordering) : Nat :=
  match ord with
  | .lt => cur - min (cur - tgt) cap
  | .gt => cur + min (tgt - cur) cap
  | .eq => cur

/-- nudgeThreshold(current, target, maxChangePct=num/den). -/
def nudge_thr (cur tgt num den : Nat) : Nat :=
  nudge_go cur tgt ((cur * num) / den) (natCmp tgt cur)

/-- Evolution target: current * (1 plus/minus lift), lift = lnum/lden, saturating down. -/
def evolve_tgt (cur : Nat) (up : Bool) (lnum lden : Nat) : Nat :=
  match up with
  | true => cur + (cur * lnum) / lden
  | false => cur - (cur * lnum) / lden

/-- evolveThresholds one leg: nudge toward the lift target, then pin to band. -/
def evolve_thr (cur : Nat) (up : Bool) (lnum lden nnum nden lo hi : Nat) : Nat :=
  clamp_thr (nudge_thr cur (evolve_tgt cur up lnum lden) nnum nden) lo hi

/-- computeFeeIlRatio zero-IL branch: il<=0 -> fees>0 ? MAX : 0. -/
def fee_ratio_zero (fees : Nat) : Nat :=
  match fees with
  | 0 => 0
  | _ + 1 => 2000

def fee_ratio_nz (fees il : Nat) : Nat := min (fees / il) 2000

def fee_ratio (fees il : Nat) : Nat :=
  match il with
  | 0 => fee_ratio_zero fees
  | p + 1 => fee_ratio_nz fees (p + 1)

/-- feeIlRatioKnown: datapi-only (strategy-service.ts computeMetrics). -/
def fee_known (datapi : Bool) : Bool := datapi

/-- [fee-il-gate] ENTER floor: blocks iff protection on AND ratio known AND
ratio < min. Unknown (modeled) ratios pass through — never vote. -/
def enter_blocked (il_on known : Bool) (ratio floor : Nat) : Bool :=
  il_on && (known && decide (ratio < floor))

/-- [drift-gate] ENTER predicate: rejects a normal-lane pool whose net drift is
strictly below the floor magnitude. Sign/magnitude split keeps Nat total:
(true, m) means -m bins. Runner/launch lanes exempt at call site. -/
def drift_rejects (neg : Bool) (mag floor_mag : Nat) : Bool :=
  neg && decide (floor_mag < mag)

/-- Fee/IL EXIT (`engine/fee-il-exit.ts` `feeIlExitFires` — the ONE predicate
behind replay, live and the launch lifecycle): fires iff the ratio is known
(measured fees, datapi-only), the position is mature, the bin reserves are
known, and the ratio is below 0.5.

`bin_known` is the `binUtilizationKnown` veto, and it is part of the predicate,
not a TS-only guard bolted beside it: with the bin reserves unknown the IL
concentration multiplier falls back to its 1x minimum, which inflates the ratio
and suppresses the exit anyway — so an untrustworthy ratio must not vote at
all. Without this input the kernel could not state the launch lane's rule, and
the lane would be free to drift back to the bare `known && mature && ratio`
form (the #774 review finding). -/
def fee_exit_fires (known mature bin_known : Bool) (ratio : Nat) : Bool :=
  known && (mature && (bin_known && decide (ratio < 50)))

/-- Paper accrual guard: paper mode AND no on-chain pubkey AND datapi source. -/
def accrual_allowed (paper onchain datapi : Bool) : Bool :=
  paper && (!onchain && datapi)

/-- TA-exhaustion EXIT confluence (`engine/ta-exhaustion.ts`): fires iff
RSI(2) is overbought AND (close above BB-upper OR first MACD-green histogram).
The TS side computes RSI/BB/MACD and passes three bools — the kernel is the
pure AND/OR gate. Fail-open cold start lives at the call site. -/
def ta_exhausted (rsi_overbought above_bb_upper macd_first_green : Bool) : Bool :=
  rsi_overbought && (above_bb_upper || macd_first_green)

/-- [ta-gate] bear-lane ENTER damper (`engine/ta-signals.ts`): blocks iff the
gate is enabled AND the signal is known AND (extended top OR broken support).
Cold start (known=false) and disabled never block; EXIT precedence untouched. -/
def ta_enter_blocked (enabled known extended_top broken_support : Bool) : Bool :=
  enabled && (known && (extended_top || broken_support))

/-- RWA market-hours ENTER gate (`evaluateRwaMarketHoursGate`): blocks iff
the guard is enabled AND a pool leg is a configured RWA mint AND the US
equity session is closed (pre-close buffer/holiday/early close projected
into `market_open`). Disabled, non-RWA, and open-session pools never block. -/
def rwa_market_hours_blocks_enter (enabled is_rwa market_open : Bool) : Bool :=
  enabled && is_rwa && !market_open

/-- RWA market-hours deterministic EXIT: a closed-session RWA pool exits every
open position; no open position, open session, disabled, or non-RWA never
exits. Mark-independent by construction (no price/mark input). -/
def rwa_market_hours_exits
    (enabled is_rwa market_open has_open_position : Bool) : Bool :=
  rwa_market_hours_blocks_enter enabled is_rwa market_open && has_open_position

/-- Pure-bool exit-order gate (NOT wired into `checkDeterministicExits`):
TP-ladder hit wins over TA-exhaustion, which wins over any loss-side signal. -/
def exit_order (tp_hit ta_hit loss_hit : Bool) : Nat :=
  match tp_hit, ta_hit, loss_hit with
  | true, _, _ => 1
  | false, true, _ => 2
  | false, false, true => 3
  | false, false, false => 0

/-- Capital-protection EXIT: fires on the danger signal alone — the confidence
argument is accepted and dropped, so no confidence value can block it. -/
def capital_exit (danger : Bool) (_conf : Nat) : Bool := danger

/-- URANUS-class loss-magnitude floor: mark PnL ≤ -(deposit × pct). `pnl` is a
(negative?, magnitude) pair — (true, m) means -$m. The floor magnitude is
PRECOMPUTED by the host (deposited × min(pct,1)); the kernel owns the proven
COMPARISON (at-or-below). -/
def loss_magnitude_fires (pnl_neg : Bool) (pnl_mag floor_mag : Nat) : Bool :=
  match pnl_neg with
  | true => decide (floor_mag ≤ pnl_mag)
  | false => false

/-- Dust-cleanup EXIT arm: REAL mark STRICTLY below the dust threshold,
threshold > 0 (`floor_on` projects `dustExitUsd > 0` at the call site). -/
def dust_exit_fires (floor_on : Bool) (mark floor : Nat) : Bool :=
  floor_on && decide (mark < floor)

/-! ## PnL accounting (position lifecycle)

Ported from `netWithdrawnUsd` / `computeEntryOverheadUsd` and
`computeRealizedPnlUsd`. Units: whole US cents (Nat). Saturating subtraction
IS the max(0, …) floor. -/

/-- Deposit-only realized value for an exit: gross back minus entry overhead.
The host refuses to BOOK a negative net (gross below overhead resolves to
NULL realized, never the floored 0 this saturating subtraction yields) —
the gate is a host-side pricing condition like `ta_known`, so the cent
arithmetic below is unchanged: it describes booked values only. -/
def net_withdrawn (gross_c overhead_c : Nat) : Nat := gross_c - overhead_c

/-- Realized gain: what is left after covering the cost basis. -/
def realized_gain_c (gross_c overhead_c prior_fees_c rewards_c deposit_c : Nat) : Nat :=
  (net_withdrawn gross_c overhead_c + prior_fees_c + rewards_c) - deposit_c

/-- Realized loss magnitude: the shortfall. Exactly one of gain/loss is non-zero. -/
def realized_loss_c (gross_c overhead_c prior_fees_c rewards_c deposit_c : Nat) : Nat :=
  deposit_c - (net_withdrawn gross_c overhead_c + prior_fees_c + rewards_c)

/-- Net realized gain with the CLOSE-cost leg, totals form (no intermediate
saturation), matching the TS float identity exactly. -/
def realized_net_gain_c
    (gross_c overhead_c close_costs_c prior_fees_c rewards_c deposit_c : Nat) : Nat :=
  (gross_c + prior_fees_c + rewards_c) - (overhead_c + close_costs_c + deposit_c)

def realized_net_loss_c
    (gross_c overhead_c close_costs_c prior_fees_c rewards_c deposit_c : Nat) : Nat :=
  (overhead_c + close_costs_c + deposit_c) - (gross_c + prior_fees_c + rewards_c)

/-- Rolling realized-PnL halt: arms strictly BELOW the threshold. -/
def halt_armed (rolling_neg : Bool) (rolling_mag threshold_mag : Nat) : Bool :=
  match rolling_neg with
  | true => decide (threshold_mag < rolling_mag)
  | false => false

/-- Rolling halt with an operator-override baseline (`prism resume --pnl-halt`):
the host computes `(rolling_neg, rolling_mag)` over POST-baseline closes only
and sets `has_post` when the post-baseline window holds any known realized
close. Pre-baseline closes therefore never halt (including the 0-open-position
deadlock: an empty post-baseline window is quiet), and post-baseline evidence
decides exactly as `halt_armed`. -/
def halt_armed_since (has_post rolling_neg : Bool) (rolling_mag threshold_mag : Nat) : Bool :=
  match has_post with
  | false => false
  | true => halt_armed rolling_neg rolling_mag threshold_mag

/-- Break-even hold in whole DAYS: days = cost_bps * 365 / apr_bps (floored). -/
def break_even_days (cost_bps apr_bps : Nat) : Nat := (cost_bps * 365) / apr_bps

/-- Entry cost basis gap: cash that left the wallet beyond the deposit. -/
def entry_overhead_c (spent_c deposit_c : Nat) : Nat := spent_c - deposit_c

/-- Both-legs-or-NULL ledger booking gate. `cents` is the magnitude of the
realized amount; the existing gain/loss kernels retain its direction. Pricing
or overhead uncertainty and a gross withdrawal below overhead book no value. -/
def booked_realized
    (overhead_known gross_ge_overhead legs_priced : Bool)
    (gain_c loss_c : Nat) : Bool × Nat :=
  if overhead_known && gross_ge_overhead && legs_priced
  then (true, gain_c + loss_c)
  else (false, 0)

/-- AX-X min-ticket guard (`isBelowMinTicket`): only a positive finalized
size below a positive configured minimum blocks. Zero disables the guard;
zero-sized entries pass this particular predicate. -/
def min_ticket_blocks (size_c min_c : Nat) : Bool :=
  decide (0 < size_c) && decide (0 < min_c) && decide (size_c < min_c)

/-- Rent-exempt reserve for ONE current-layout DLMM bin-array account in
lamports: `(128 + 10_136) * 6_960`. The account is a POOL-level account — the
entry that first covers the 70-bin chunk pays it and closing the position never
refunds it, so it is a non-refundable cost, not a refundable lock. -/
def dlmm_bin_array_rent_lamports : Nat := 71437440

/-- Total non-refundable DLMM bin-array rent for `count` newly initialized
accounts. -/
def new_bin_array_rent_lamports (count : Nat) : Nat :=
  count * dlmm_bin_array_rent_lamports

/-- Hard pre-entry new-bin-array rent abort (`ENTRY_ABORT_NEW_BIN_ARRAY_RENT`,
default on): abort iff enabled and at least one CONFIRMED new array. The host
passes the confirmed missing count (an unreadable account read is unknown and
never reaches this kernel as positive); EXIT/reclaim never consult it. -/
def new_bin_array_rent_abort (enabled : Bool) (count : Nat) : Bool :=
  enabled && decide (0 < count)

/-- Dynamic ticket floor: max(static floor, equity × pct in basis points).
The percentage term is floored in Nat cents; `pct_bps = 0` preserves the
static floor exactly. This is the minimum fed to `min_ticket_blocks`. -/
def dynamic_min_ticket_cents (static_min_c equity_c pct_bps : Nat) : Nat :=
  max static_min_c ((equity_c * pct_bps) / 10000)

/-- Dynamic ticket ceiling: min(static ceiling, equity × pct in basis
points). The static ceiling remains the absolute safety cap; matching
`dynamicMaxEntrySizeUsd`, a zero percentage (`pct_bps = 0`) OR zero equity
(`equity_c = 0`) disables the percentage cap and returns `static_max_c`
exactly (the host projects non-finite/negative pct or equity to 0). -/
def dynamic_max_ticket_cents (static_max_c equity_c pct_bps : Nat) : Nat :=
  match pct_bps, equity_c with
  | 0, _ => static_max_c
  | _, 0 => static_max_c
  | _, _ => min static_max_c ((equity_c * pct_bps) / 10000)

/-- Percentage-ceiling cap on a finalized ENTER size
(`capEntrySizeToPercentageCeiling` / `capEntrySizeToDynamicMax`): disabled
when `pct_bps = 0` or `equity_c = 0` (size unchanged), otherwise the size is
capped to `floor(equity × pct)` cents. Always non-raising and never exceeds
the enabled percentage ceiling. -/
def cap_entry_size_pct_c (size_c equity_c pct_bps : Nat) : Nat :=
  match pct_bps, equity_c with
  | 0, _ => size_c
  | _, 0 => size_c
  | _, _ => min size_c ((equity_c * pct_bps) / 10000)

/-- Active-band depth share cap on an entry size (`activeBandDepthCapUsd` /
`computeEntrySizeUsd` / `computeSlotAwareEntrySizeUsd`): disabled when
`cap_bps = 0` (knob off) or `depth_cents = 0` (depth unmeasured), otherwise
the ticket is capped to `floor(depth_cents × cap_bps / 10000)` cents. Always
non-raising and never exceeds the enabled depth share. -/
def active_depth_cap_cents (raw_cents depth_cents cap_bps : Nat) : Nat :=
  match cap_bps, depth_cents with
  | 0, _ => raw_cents
  | _, 0 => raw_cents
  | _, _ => min raw_cents ((depth_cents * cap_bps) / 10000)

/-- AX-X exit-impact guard (`exceedsExitImpactPct`): on cent-quantized
spot/quoted values, blocks when the impact `1 - quoted/spot` is strictly
above `max_bps / 10000`. Cross-multiplied (`max_bps * spot_c <
(spot_c - quoted_c) * 10000`) so the comparison is exact in Nat; a
quoted value at or above spot saturates the subtraction to 0 and never
blocks, and a zero spot never blocks (unknown fails open in TS). -/
def exit_impact_blocks (spot_c quoted_c max_bps : Nat) : Bool :=
  decide (0 < spot_c) && decide (max_bps * spot_c < (spot_c - quoted_c) * 10000)

/-- Quoted settlement-sale shortfall in basis points:
`max(0, (spot - quoted) / spot) × 10000`, floored. A zero spot
(unpriceable leg) returns 0 — the guard stays blind/fail-open, matching
`settlementQuoteShortfallPct`. -/
def settlement_shortfall_bps (spot_c quoted_c : Nat) : Nat :=
  match spot_c with
  | 0 => 0
  | _ + 1 => ((spot_c - quoted_c) * 10000) / spot_c

/-- Settlement shortfall guard comparison `shortfall > max_bps`, exact in Nat
on cent-quantized spot/quoted values (a zero spot never blocks; fail-open). -/
def settlement_shortfall_blocks (spot_c quoted_c max_bps : Nat) : Bool :=
  decide (0 < spot_c) && decide (max_bps * spot_c < (spot_c - quoted_c) * 10000)

/-- Dyadic settlement probe chunk: `amount / divisor` (BigInt floor division
in `dyadicSaleProbe`). Divisors are 2, 4, 8 (½, ¼, ⅛). -/
def dyadic_chunk (amount divisor : Nat) : Nat := amount / divisor

/-- Remainder after a dyadic chunk; conservation is `chunk + remainder = amount`. -/
def dyadic_remainder (amount divisor : Nat) : Nat := amount - amount / divisor

/-- A dyadic probe chunk is usable only when positive, strictly smaller than
the full amount, and different from the previous chunk (`isUsableProbeChunk`;
the ⅛ dust floor is the last quotable probe, so a tiny remainder never
strands tokens when a smaller chunk is still vendible). -/
def probe_chunk_usable (chunk amount previous : Nat) : Bool :=
  decide (0 < chunk) && decide (chunk < amount) && decide (chunk ≠ previous)

/-- AX-X scan-cycle budget: held pools are always evaluated; a zero budget is
off; otherwise a new pool skips once elapsed time reaches the budget. -/
def budget_skips (budget_ms elapsed_ms : Nat) (is_held : Bool) : Bool :=
  !is_held && decide (0 < budget_ms) && decide (budget_ms ≤ elapsed_ms)

/-! ## TA-exhaustion projected P&L + policy (#237)

Ported from `taExhaustionNetPnlUsd`, `taExhaustionPnlGateSatisfied`,
`taExhaustionVote` and the reasoning label. Units: whole US cents. The label
is 0 = projected P&L unknown, 1 = losing position, 2 = profit-exhaustion. -/

def ta_income_c (mark_c fees_c rewards_c pending_fees_c pending_rewards_c : Nat) : Nat :=
  (mark_c + fees_c) + (rewards_c + (pending_fees_c + pending_rewards_c))

def ta_outgo_c (deposit_c rebalance_c close_c : Nat) : Nat :=
  deposit_c + (rebalance_c + close_c)

def ta_gain_c
    (mark_c fees_c rewards_c pending_fees_c pending_rewards_c deposit_c rebalance_c close_c :
      Nat) : Nat :=
  ta_income_c mark_c fees_c rewards_c pending_fees_c pending_rewards_c -
    ta_outgo_c deposit_c rebalance_c close_c

def ta_loss_c
    (mark_c fees_c rewards_c pending_fees_c pending_rewards_c deposit_c rebalance_c close_c :
      Nat) : Nat :=
  ta_outgo_c deposit_c rebalance_c close_c -
    ta_income_c mark_c fees_c rewards_c pending_fees_c pending_rewards_c

/-- Provenance: any unknown leg makes the projection unknown. -/
def ta_known (mark_known pending_known overhead_known net_known : Bool) : Bool :=
  mark_known && (pending_known && (overhead_known && net_known))

/-- 0 unknown / 1 losing / 2 profit-exhaustion (net >= 0). -/
def ta_label (loss_c : Nat) (known : Bool) : Nat :=
  match loss_c, known with
  | 0, false => 0
  | 0, true => 2
  | _ + 1, false => 0
  | _ + 1, true => 1

/-- Non-negative projected P&L requires a KNOWN projection with zero loss. -/
def ta_nonnegative (known : Bool) (loss_c : Nat) : Bool :=
  match known, loss_c with
  | false, _ => false
  | true, 0 => true
  | true, _ + 1 => false

/-- TA-exhaustion P&L gate (profit-only): the exit requires a KNOWN
nonnegative projected P&L. Unknown projections and losses never pass;
measured fee/IL is not an alternative permission to close a loss. -/
def ta_pnl_gate (known : Bool) (loss_c : Nat) : Bool :=
  ta_nonnegative known loss_c

/-- TA_EXHAUSTION_MIN_HOLD_MS: at/above the floor passes; floor 0 always passes. -/
def ta_hold_ok (age_ms min_hold_ms : Nat) : Bool := decide (min_hold_ms ≤ age_ms)

/-- TA_EXHAUSTION_RSI_THRESHOLD: strict overbought (rsi > threshold). -/
def ta_rsi_trips (rsi threshold : Nat) : Bool := decide (threshold < rsi)

/-- Full TA vote: enabled AND mature AND confluence AND P&L policy. -/
def ta_vote (enabled hold_ok confluent pnl_ok : Bool) : Bool :=
  enabled && (hold_ok && (confluent && pnl_ok))

/-! ## Selection + evolution -/

/-- One admission floor (TVL, fees24h, volume24h, holders all reduce to this). -/
def pool_admitted (value floor : Nat) : Bool := decide (floor ≤ value)

/-- How many pools actually get scanned: ranked ∩ TOP_K ∩ MAX_POOLS. -/
def active_count (ranked top_k max_pools : Nat) : Nat := min (min ranked top_k) max_pools

/-! ## Dynamic hold (time in whole HOURS; money in whole cents) -/

/-- Break-even hold: cost × age / fees (floored). -/
def break_even_hold_h (cost_c age_h fees_c : Nat) : Nat := (cost_c * age_h) / fees_c

/-- The measured hold when known (non-zero), else the configured fallback. -/
def maturity_gate_s (measured_s fallback_s : Nat) (nonzero : Bool) : Nat :=
  match nonzero with
  | true => measured_s
  | false => fallback_s

/-! ## Entry momentum (normal / market lane)

Ported from `entryMomentumBoost` and `normalEntryConfidence`. Fixed-point unit
is THOUSANDTHS. Division ROUNDS to nearest (round_div), matching TS parity. -/

/-- Round-to-nearest division: (num + den/2) / den, floored. -/
def round_div (num den : Nat) : Nat := (num + den / 2) / den

/-- Momentum credit: negative drift contributes ZERO; unknown reference (0)
contributes zero rather than dividing. -/
def momentum_scaled (neg : Bool) (drift ref weight_milli : Nat) : Nat :=
  match neg, ref with
  | true, _ => 0
  | false, 0 => 0
  | false, p + 1 => round_div (min drift (p + 1) * weight_milli) (p + 1)

/-- Static-fee confidence term: min(0.500 + feeIl×0.05, 0.850) in milli. -/
def conf_ceiling_fee_milli : Nat := 7000

def conf_flat (fee_il_milli : Nat) : Nat :=
  min (500 + round_div (min fee_il_milli conf_ceiling_fee_milli) 20) 850

/-- normalEntryConfidence in milli, contributions combined BEFORE the single
rounding (rounding separately broke parity: 0.566 vs 0.565). -/
def normal_conf_milli (fee_il_milli : Nat) (neg : Bool) (drift ref weight_milli : Nat) : Nat :=
  match neg, ref with
  | true, _ => conf_flat fee_il_milli
  | false, 0 => conf_flat fee_il_milli
  | false, r + 1 =>
      min
        (500 +
          round_div
            (min fee_il_milli conf_ceiling_fee_milli * (r + 1) +
              min drift (r + 1) * (weight_milli * 20))
            (20 * (r + 1)))
        850

/-- Evolution may move a threshold, but a hard safety floor still bounds it. -/
def with_hard_floor (evolved hard_floor : Nat) : Nat := max evolved hard_floor

/-! ## Candidate gates + provenance-aware confidence (replay parity) -/

def candidate_fee_leg (fees_known : Bool) (ratio_milli min_milli : Nat) : Bool :=
  match fees_known with
  | true => decide (min_milli * 3 < ratio_milli * 2)
  | false => true

/-- The volume-authenticity ENTER floor is an INPUT, not a constant: it is the
operator's `ENTRY_VOLUME_AUTH_MIN` (clamped up to `VOLUME_AUTH_THRESHOLD` at
load). Comparison is inclusive (`auth >= min_auth_milli`), so a threshold can
address its own value — a 0.80 floor admits a 0.80 print. The other legs stay
strict (they are multipliers, not operator-set thresholds). -/
def candidate_gates
    (fees_known : Bool) (ratio_milli min_milli : Nat)
    (vol_known : Bool) (auth_milli min_auth_milli : Nat)
    (bin_known : Bool) (bin_util_milli : Nat)
    (tvl_usd min_tvl_usd : Nat) : Bool :=
  candidate_fee_leg fees_known ratio_milli min_milli &&
    ((vol_known && decide (min_auth_milli <= auth_milli)) &&
      ((bin_known && decide (400 < bin_util_milli)) &&
        decide (min_tvl_usd * 2 < tvl_usd)))

def known_conf_vol_term (vol_known : Bool) (auth_milli : Nat) : Nat :=
  match vol_known with
  | true => 100 + round_div (auth_milli - 800) 4
  | false => 0

def known_conf_bin_term (bin_known : Bool) (bin_util_milli : Nat) : Nat :=
  match bin_known with
  | true => 50 + round_div bin_util_milli 10
  | false => 0

def confidence_from_known
    (vol_known : Bool) (auth_milli : Nat)
    (bin_known : Bool) (bin_util_milli : Nat)
    (neg : Bool) (drift ref boost_milli : Nat) : Nat :=
  min
    ((500 + known_conf_vol_term vol_known auth_milli +
        known_conf_bin_term bin_known bin_util_milli) +
      momentum_scaled neg drift ref boost_milli)
    850

def lane_conf (measured : Bool) (ratio_milli base_milli slope_milli cap_milli : Nat) : Nat :=
  match measured with
  | true => min (base_milli + round_div (ratio_milli * slope_milli) 1000) cap_milli
  | false => base_milli

/-- `feeScoreTerm` in thousandths of a score point: measured fees only, ratio
capped at `MAX_FEE_IL_RATIO` = 20 (20000 milli), weight in milli. A modeled or
fabricated ratio (`fees_measured = false`, gecko/heuristic) contributes 0 and
never votes in either direction. -/
def fee_score_term_milli (fees_measured : Bool) (ratio_milli weight_milli : Nat) : Nat :=
  match fees_measured with
  | false => 0
  | true => (min ratio_milli 20000 * weight_milli) / 1000

/-- Weighted entry score in milli with the fee-term provenance gate: the host
supplies the measured non-fee terms as `base_milli`; the kernel owns the
unknown-fee exclusion (`feeScoreTerm = 0` when unmeasured). -/
def weighted_entry_score_milli
    (fees_measured : Bool) (ratio_milli weight_milli base_milli : Nat) : Nat :=
  base_milli + fee_score_term_milli fees_measured ratio_milli weight_milli

/-! ## Equity trailing stop (money in CENTS, fractions in MILLI) -/

/-- equity = mark + max(0, fees+rewards - recompounded). -/
def equity_cents (mark_c banked_c recomp_c : Nat) : Nat :=
  mark_c + (banked_c - recomp_c)

def equity_peak_c (highest_c equity_c : Nat) : Nat := max highest_c equity_c

/-- Drawdown vs the peak in milli (rounded); equity above peak reads 0. -/
def drawdown_below_peak (above_peak : Bool) (highest_c equity_c : Nat) : Nat :=
  match above_peak with
  | true => 0
  | false => round_div ((highest_c - equity_c) * 1000) highest_c

def drawdown_milli (highest_c equity_c : Nat) : Nat :=
  match highest_c with
  | 0 => 0
  | _ + 1 => drawdown_below_peak (decide (highest_c < equity_c)) highest_c equity_c

/-- Confirm-cycle counter: breach increments, recovery resets to zero. -/
def next_breach_count (breached : Bool) (prev : Nat) : Nat :=
  match breached with
  | true => prev + 1
  | false => 0

/-- Fire condition: launch positions are EXEMPT; otherwise strict drawdown >
threshold AND confirmed breach count reached the required cycles. -/
def trailing_fires
    (is_launch : Bool) (dd_milli threshold_milli breaches required : Nat) : Bool :=
  !is_launch && (decide (threshold_milli < dd_milli) && decide (required ≤ breaches))

/-! ## TA maturity floor (money in CENTS, time in HOURS) -/

def ta_maturity_rt_h (accrued_c roundtrip_c age_h fallback_h : Nat) : Nat :=
  match roundtrip_c with
  | 0 => fallback_h
  | _ + 1 => round_div (roundtrip_c * age_h) accrued_c

def ta_maturity_dynamic_h (accrued_c roundtrip_c age_h fallback_h : Nat) : Nat :=
  match age_h with
  | 0 => fallback_h
  | _ + 1 => ta_maturity_rt_h accrued_c roundtrip_c age_h fallback_h

def ta_maturity_ge
    (covered : Bool) (accrued_c roundtrip_c age_h fallback_h static_h : Nat) : Nat :=
  match covered with
  | false => max static_h fallback_h
  | true => max static_h (ta_maturity_dynamic_h accrued_c roundtrip_c age_h fallback_h)

def ta_maturity_h
    (floor_on : Bool) (accrued_c roundtrip_c age_h fallback_h static_h : Nat) : Nat :=
  match floor_on with
  | false => static_h
  | true =>
      ta_maturity_ge (decide (roundtrip_c ≤ accrued_c)) accrued_c roundtrip_c age_h fallback_h
        static_h

/-! ## Yield-regression predicate (APRs in MILLI-percent) -/

/-- Fires iff entry > 0 AND current > 0 AND current*1000 < entry*pct (strict). -/
def yield_regression_fires (current_milli entry_milli pct_milli : Nat) : Bool :=
  decide (0 < entry_milli) &&
    (decide (0 < current_milli) && decide (current_milli * 1000 < entry_milli * pct_milli))

/-! ## Quantized decision-core guards (`decide-guards` family) -/

/-- Hold-bias suppression: enabled, in range, priced, at/above 90% of deposit. -/
def hold_bias_in_range_non_underwater
    (enabled out_of_range known : Bool) (current_micro deposited_micro : Int) : Bool :=
  enabled && !out_of_range && known &&
    decide (deposited_micro * 9 ≤ current_micro * 10)

/-- Yield-regression code: 0 none, 1 fires, 2 hold-bias suppressed. -/
def yield_regression_code
    (mature is_launch datapi hold_bias_enabled out_of_range hold_bias_known : Bool)
    (current_apr_bps entry_apr_bps regression_ppm current_micro deposited_micro : Int) : Nat :=
  if !mature || is_launch || !datapi then 0
  else if decide (current_apr_bps ≤ 0) then 0
  else if decide (entry_apr_bps ≤ 0) then 0
  else if decide (regression_ppm ≤ 0) then 0
  else if !decide (current_apr_bps * 1000000 < entry_apr_bps * regression_ppm) then 0
  else if hold_bias_in_range_non_underwater hold_bias_enabled out_of_range hold_bias_known
      current_micro deposited_micro then 2
  else 1

/-- Confirmed trailing-stop predicate over the integer counter. -/
def trailing_confirm_fires
    (is_launch breached : Bool) (breach_count required_cycles : Nat) : Bool :=
  !is_launch && breached && decide (required_cycles ≤ breach_count)

/-- Hot-window exit code: 0 none, 1 halt, 2 oor, 3 timebox. -/
def hot_window_exit_code
    (mode_hot halted out_of_range age_known hold_max_known : Bool)
    (age_ms hold_max_ms : Nat) : Nat :=
  if !mode_hot then 0
  else if halted then 1
  else if out_of_range then 2
  else if !age_known then 3
  else if hold_max_known && decide (hold_max_ms ≤ age_ms) then 3
  else 0

/-- Loss-cap breach over micro-USD: loss × 10000 ≥ deposited × floor (floor ≤ 10000). -/
def loss_cap_breached
    (valid : Bool) (deposited_micro : Nat) (current_micro : Int)
    (fees_micro rewards_micro floor_bps : Nat) : Bool :=
  let floor := min floor_bps 10000
  if !valid || floor = 0 then false
  else
    let loss := Int.ofNat deposited_micro - current_micro - Int.ofNat fees_micro -
      Int.ofNat rewards_micro
    decide (0 < loss) &&
      decide (Int.ofNat deposited_micro * Int.ofNat floor ≤ loss * 10000)

/-- IL-dominance gate over micro-USD + ppm factor. -/
def il_dominance_fires
    (enabled out_of_range known : Bool) (hodl_micro current_micro fees_micro : Int)
    (factor_ppm min_micro : Nat) : Bool :=
  if !enabled || !out_of_range || !known then false
  else
    let il := hodl_micro - current_micro
    if !decide (0 < il) then false
    else if !decide (Int.ofNat min_micro < il) then false
    else if !decide (0 < fees_micro) then true
    else decide (Int.ofNat factor_ppm * fees_micro < il * 1000000)

/-- Ordered exit-reason ladder: first present flag wins. -/
def exit_ladder_code
    (loss_cap ta il_dominance yield_regression fee_decay fee_il volume_auth trailing : Bool) : Nat :=
  if loss_cap then 1
  else if ta then 2
  else if il_dominance then 3
  else if yield_regression then 4
  else if fee_decay then 5
  else if fee_il then 6
  else if volume_auth then 7
  else if trailing then 8
  else 0

def exit_ladder_confidence_ppm (code : Nat) : Nat :=
  if code = 0 then 0
  else if code ≤ 4 then 1000000
  else if code = 6 then 750000
  else 800000

/-- Pre-candidate reject precedence: 0 none, 1 ta, 2 drift, 3 fee-IL floor. -/
def pre_candidate_reject_code
    (ta_blocked drift_rejected fee_il_floor_rejected : Bool) : Nat :=
  if ta_blocked then 1
  else if drift_rejected then 2
  else if fee_il_floor_rejected then 3
  else 0

/-! ## Expected-profit ENTER gate (money in whole CENTS) -/

/-- Blocks iff measurable AND gross <= roundtrip cost + min-net allowance. -/
def expected_profit_blocks (measurable : Bool) (gross_c cost_c min_net_c : Nat) : Bool :=
  measurable && decide (gross_c ≤ cost_c + min_net_c)

/-- Volume-authenticity EXIT: measured AND score strictly below threshold. -/
def volume_auth_fires (measured : Bool) (auth_milli threshold_milli : Nat) : Bool :=
  measured && decide (auth_milli < threshold_milli)

/-- Volume-authenticity fee-rate outlier band (`checkVolumeAuthenticity`):
measured fees/volume in basis points, lower floor 2 bps (0.0002 fraction).
The upper ceiling respects the pool's configured fee model:
`max(2%, baseFeeRate + dynamicFeePct + 1pp headroom)` when fee config is
known, otherwise the legacy 2% ceiling (200 bps). BinStep-100 pools have a
2% base fee PLUS a dynamic component, so a hardcoded 2% ceiling falsely
penalized legitimate high-fee pools to exactly 0.8 (strict >0.8 gate fail). -/
def volume_auth_fee_rate_ceiling_bps
    (has_config : Bool) (base_bps dynamic_bps : Nat) : Nat :=
  if has_config then max 200 (base_bps + dynamic_bps + 100) else 200

def volume_auth_fee_rate_outlier
    (measured : Bool) (fee_bps : Nat) (has_config : Bool)
    (base_bps dynamic_bps : Nat) : Bool :=
  measured &&
    (decide (fee_bps < 2) ||
      decide (volume_auth_fee_rate_ceiling_bps has_config base_bps dynamic_bps < fee_bps))
/-! ## Normal-lane 1h fee-decay EXIT (#575) -/

/-- Observed per-position peak 1h fees in cents: a measured observation raises
the peak monotonically; unmeasured leaves it untouched (fail-closed, no
lookahead). Mirrors `updateFeeDecayPeak` in engine/fee-decay-exit.ts. -/
def fee_decay_peak (prev_c current_c : Nat) (measured : Bool) : Nat :=
  if measured then max prev_c current_c else prev_c

/-- Complete fee-decay EXIT predicate (`feeDecayExitFires`): enabled AND
normal lane (launch/hot-window host-project false) AND measured datapi fee
AND minimum age met AND a strictly positive cent peak AND not hold-bias
suppressed (hold-bias suppresses only in-range non-underwater positions when
enabled) AND current cents strictly below `decay_bps` of the peak. Equality
holds; `decay_bps = 0` never fires. -/
def fee_decay_fires
    (enabled normal_lane measured hold_bias in_range_non_underwater : Bool)
    (age_ms min_age_ms peak_cents current_cents decay_bps : Nat) : Bool :=
  enabled && normal_lane && measured &&
    decide (min_age_ms ≤ age_ms) &&
    decide (0 < peak_cents) &&
    !(hold_bias && in_range_non_underwater) &&
    decide (current_cents * 10000 < peak_cents * decay_bps)

/-! ## Positive-PnL-floored trailing take-profit -/

/-- Hard profit floor in basis points (`TRAILING_TP_MIN_PROFIT_FLOOR_PCT`
= 0.001 = 10 bps): the trail never fires at or below break-even. -/
def trailing_tp_floor_bps : Nat := 10

/-- Armed iff the effective peak (current or persisted peak equity, the peak
always counting the verified current observation) is at or above the
activation threshold over the deposited basis. -/
def trailing_tp_armed
    (deposited_c current_c peak_c activation_bps : Nat) : Bool :=
  decide (deposited_c * (10000 + activation_bps) ≤ max current_c peak_c * 10000)

/-- Complete trailing take-profit EXIT predicate (`evaluateTrailingTakeProfit`
in `engine/trailing-tp.ts`) over integer cents/bps: usable basis, known net
floor, a valid trail band (`0 < drop_bps < activation_bps`), armed peak,
current equity at or above the 10 bps profit floor, retraced to the trail
trigger `max(floor, peak_pnl - drop)` (equality fires) and net PnL in cents at
or above `min_net_cents`. -/
def trailing_tp_fires
    (basis_usable min_net_known : Bool)
    (deposited_c current_c peak_c activation_bps drop_bps min_net_cents : Nat) : Bool :=
  let band_valid :=
    decide (0 < activation_bps) && decide (0 < drop_bps) && decide (drop_bps < activation_bps)
  let peak_eff := max current_c peak_c
  let armed := decide (deposited_c * (10000 + activation_bps) ≤ peak_eff * 10000)
  let at_floor :=
    decide (deposited_c * (10000 + trailing_tp_floor_bps) ≤ current_c * 10000)
  let below_floor :=
    decide (current_c * 10000 ≤ deposited_c * (10000 + trailing_tp_floor_bps))
  let trail_hit :=
    decide (current_c * 10000 + deposited_c * drop_bps ≤ peak_eff * 10000)
  let net_ok := decide (deposited_c + min_net_cents ≤ current_c)
  basis_usable && min_net_known && band_valid && armed && at_floor &&
    (below_floor || trail_hit) && net_ok

/-! ## Launch stale out-of-range no-fee EXIT -/

/-- Complete launch stale out-of-range no-fee exit predicate
(`launchPositionExit` reason "stale-no-fee" in `engine/launch-position.ts`):
fires iff the position is out of range AND current 1h fees are fresh measured
datapi fees AND fees are known AND the stale threshold is positive
(`stale_exit_minutes = 0` disables) AND the out-of-range duration reached
`stale_exit_minutes` AND measured 1h fees sit at or below the $0.01 dust
floor (1 cent). Unmeasured/non-datapi or stale-state fees, in-range
positions, within-grace durations and healthy fees never fire. -/
def launch_stale_no_fee_fires
    (out_of_range fees_fresh fees_known : Bool)
    (oor_ms now_ms stale_exit_minutes fee_cents : Nat) : Bool :=
  out_of_range && fees_fresh && fees_known &&
    decide (0 < stale_exit_minutes) &&
    decide (stale_exit_minutes * 60000 ≤ now_ms - oor_ms) &&
    decide (fee_cents ≤ 1)

/-! ## Launch-mode exit rule set (launch-exit family) -/

/-- Launch time-box rule: fires once `created_at_ms + timebox_ms` has
elapsed; a clock before the open timestamp never fires. -/
def launch_timebox_fires (now_ms created_at_ms timebox_ms : Nat) : Bool :=
  decide (created_at_ms ≤ now_ms) && decide (timebox_ms ≤ now_ms - created_at_ms)

/-- Launch volume-decay rule: peak and current 1h fees both known, strictly
positive peak, and current strictly below `volume_decay_bps` of the peak. -/
def launch_volume_decay_fires
    (peak_fees_known current_fees_known : Bool)
    (peak_fees_cents current_fees_cents volume_decay_bps : Nat) : Bool :=
  peak_fees_known && current_fees_known &&
    decide (0 < peak_fees_cents) &&
    decide (current_fees_cents * 10000 < peak_fees_cents * volume_decay_bps)

/-- Launch drawdown rule: inclusive `current ≤ peak × (1 - drawdown)`;
zero drawdown disables the rule and out-of-range thresholds fail closed. -/
def launch_drawdown_fires
    (peak_value_known : Bool)
    (drawdown_bps peak_value_cents current_value_cents : Nat) : Bool :=
  peak_value_known && decide (0 < drawdown_bps) && decide (drawdown_bps ≤ 10000) &&
    decide (current_value_cents * 10000 ≤ peak_value_cents * (10000 - drawdown_bps))

/-- Complete launch exit reason code; first matching rule wins in
`launchPositionExit` order: timebox (1) > volume-decay (2) > drawdown (3) >
fee-il (4) > stale-no-fee (5). 0 = hold. -/
def launch_exit_reason
    (peak_fees_known current_fees_known drawdown_peak_known fee_il_exit_fires
      stale_out_of_range stale_fees_fresh : Bool)
    (now_ms created_at_ms timebox_ms peak_fees_cents current_fees_cents volume_decay_bps
      peak_value_cents current_value_cents drawdown_bps stale_oor_since_ms
      stale_exit_minutes : Nat) : Nat :=
  if launch_timebox_fires now_ms created_at_ms timebox_ms then 1
  else if launch_volume_decay_fires peak_fees_known current_fees_known
      peak_fees_cents current_fees_cents volume_decay_bps then 2
  else if launch_drawdown_fires drawdown_peak_known drawdown_bps peak_value_cents
      current_value_cents then 3
  else if fee_il_exit_fires then 4
  else if launch_stale_no_fee_fires stale_out_of_range stale_fees_fresh current_fees_known
      stale_oor_since_ms now_ms stale_exit_minutes current_fees_cents then 5
  else 0

/-- Pool-score anti-wash/anti-thin penalty tiers (`computePoolScore` in
`engine/pool-score.ts`), in basis points of the weighted score; the worst
tier wins and 10000 = no penalty. Inputs are the TS quantization: floored
depth USD with a known flag (unknown depth never reads as thin), turnover in
milli-units (turnover x1000), measured fee rate + configured ceiling in bps
(#710 band), floored age hours with a known flag, and the snapshot-history
count when the caller supplied snapshots. The fee tier fires only when fees
are measured (certified Data API data), never on modeled fees. -/
def pool_score_penalty_bps
    (depth_known : Bool) (depth_usd turnover_milli fee_bps fee_ceiling_bps : Nat)
    (fees_measured : Bool) (age_known : Bool) (age_hours : Nat)
    (snapshots_provided : Bool) (valid_snapshots volume24h_usd : Nat) : Nat :=
  let thin :=
    if !depth_known then 10000
    else if depth_usd < 1000 then 2500
    else if depth_usd < 5000 then 7500
    else 10000
  let turnover :=
    if 10000 < turnover_milli then 5000
    else if 5000 < turnover_milli then 7500
    else 10000
  let fee :=
    if fees_measured && (decide (fee_bps < 2) || decide (fee_ceiling_bps < fee_bps)) then 6000
    else 10000
  let wash :=
    if depth_known && decide (depth_usd < 5000) && decide (100000 < volume24h_usd) then 5000
    else 10000
  let young :=
    if !age_known then 10000
    else if age_hours < 1 then 7000
    else if age_hours < 24 then 8500
    else 10000
  let history :=
    if snapshots_provided && decide (valid_snapshots < 2) then 9000 else 10000
  min (min thin turnover) (min (min fee wash) (min young history))

/-- Pool-score final clamp: integer-centi weighted score (0..10000) scaled by
the penalty tier (bps), floored, capped at 10000 (= 100.00). Mirrors the
final step of `computePoolScore` exactly. -/
def pool_score_final (weighted_centi penalty_bps : Nat) : Nat :=
  min 10000 (weighted_centi * penalty_bps / 10000)

/-- Normal-lane open-position cap: allows iff cap disabled (0) OR below cap. -/
def lane_cap_allows (open_n cap_n : Nat) : Bool :=
  decide (cap_n < 1) || decide (open_n < cap_n)

/-! ## AX-O: runner admission + risk halt/count/allocation gates

Ported from `engine/market-runner.ts` (`isMarketRunnerPool` +
`passesRunnerDriftFloor`) and `engine/risk-service.ts` gates 2a/3a plus
`evaluatePerPoolAllocation`. Decision structure only: the host projects
floats/strings to the Bool/Nat inputs below (money/APR in hundredths,
counts as Nat, saturating subtraction = the TS `Math.max(…, 0)` floors). -/

/-- Signed compare over (negative?, magnitude) pairs: a >= b. The (true, 0)
encoding is -0 = 0, so it clears only a +0 floor. -/
def signed_ge (a_neg : Bool) (a_mag : Nat) (b_neg : Bool) (b_mag : Nat) : Bool :=
  match a_neg, b_neg with
  | false, false => decide (b_mag ≤ a_mag)
  | false, true => true
  | true, false => decide (a_mag = 0) && decide (b_mag = 0)
  | true, true => decide (a_mag ≤ b_mag)

/-- DLMM bin-range containment for `[net-bleed]`: active bin inside
`[lower, upper]` inclusive. DLMM bin IDs are signed Ints (e.g. -216..-206).
Above-range (active > upper) is an unfilled dip bid / round-tripped SOL with
no IL or fee bleed; below-range (active < lower) is directional price risk. -/
def net_bleed_in_range (active lower upper : Int) : Bool :=
  decide (lower ≤ active) && decide (active ≤ upper)

/-- Signed net-bleed: gross capture (cents) strictly below harvest + churn
costs (cents). Equality (zero net) and positive net are quiet. -/
def net_bleed_signed_negative (gross_c harvest_c churn_c : Nat) : Bool :=
  decide (gross_c < harvest_c + churn_c)

/-- Complete runner `[net-bleed]` EXIT gate (`isNetBleedCandidate` +
`evaluateRunnerNetBleed`): fires iff the runner candidacy/maturity gate
holds AND fees are measured AND the active bin is genuinely in range AND a
realized observation exists AND time-in-range is strictly positive AND the
signed-net inputs are known AND the signed net is strictly negative. Unknown
inputs, zero/non-negative carry, and above/below-range positions never fire.
Age/observation maturity is projected into `candidate` (isNetBleedCandidate
with the 15m-capped min age); `obs_ok` is the realized observation window and
`tir_pos` its strictly-positive time-in-range. -/
def net_bleed_fires
    (candidate measured in_range obs_ok tir_pos inputs_known signed_neg : Bool) : Bool :=
  candidate && measured && in_range && obs_ok && tir_pos && inputs_known && signed_neg

/-- Narrow AX-X predicate matching `engine/scan-set.ts:isKnownFallingKnife`:
unknown bin drift, a non-major leg, and a known negative price change whose
magnitude strictly exceeds the drop floor. Price-change values use 1e-4
fraction units; callers project null/non-finite values through `change_known`. -/
def falling_knife_blocks
    (drift_known has_non_major change_known change_neg : Bool)
    (change_mag floor_mag : Nat) : Bool :=
  !drift_known && has_non_major && change_known && change_neg && decide (floor_mag < change_mag)

/-- Runner admission (`isMarketRunnerPool`): lane enabled AND pool admitted
to the scan set via any managed path (watchlist / market top-K / autonomous
candidates / launch radar — the host projects the union as this Bool) AND
fees measured (datapi only) AND apr > 0 AND apr >= floor AND (drift unknown
OR signed drift >= signed drift floor), with the program's AX-X falling-knife
veto. `knife_blocked` projects `isKnownFallingKnife` (unknown drift + a
non-major leg + known drop beyond the floor). Unknown drift otherwise fails
OPEN. apr/floor in hundredths of a percent; drift/floor are signed
(neg, magnitude) pairs. -/
def runner_admitted
    (enabled admitted datapi : Bool) (apr_c floor_c : Nat)
    (drift_known drift_neg : Bool) (drift_mag : Nat) (floor_neg : Bool) (floor_mag : Nat)
    (knife_blocked : Bool) :
    Bool :=
  enabled && admitted && datapi && decide (0 < apr_c) && decide (floor_c ≤ apr_c) &&
    (!drift_known || signed_ge drift_neg drift_mag floor_neg floor_mag) && !knife_blocked

/-- Rolling-PnL halt gate (risk gate 2a, `checkRollingPnlHaltGate`): blocks
iff the action is ENTER (host projects `action == "ENTER"`) and the halt is
armed. EXIT is already approved at gate 1 in TS, so it never reaches here;
HOLD/REBALANCE project is_enter=false and always pass. -/
def halt_blocks_enter (is_enter halted : Bool) : Bool := is_enter && halted

/-- Per-pool position-count gate (risk gate 3a,
`checkPerPoolPositionCapGate`): blocks iff ENTER on a present poolAddress
(host projects non-empty) with open-in-pool count at/over the cap. There is
NO cap<=0 disable in TS: max_per_pool = 0 blocks every ENTER (0 >= 0). -/
def pool_count_blocks_enter
    (is_enter pool_present : Bool) (open_in_pool max_per_pool : Nat) : Bool :=
  is_enter && (pool_present && decide (max_per_pool ≤ open_in_pool))

/-- Per-pool allocation headroom in cents: cap minus aggregate pool exposure,
saturating at 0 (TS `Math.max(perPoolCapUsd - existingExposureUsd, 0)`). -/
def alloc_headroom_c (cap_c exposure_c : Nat) : Nat := cap_c - exposure_c

/-- `evaluatePerPoolAllocation` verdict, branches in TS order: per-pool count
cap, portfolio-wide count cap, finite inputs (host-projected), then the
adjusted deposit (min of proposed and headroom) must be > 0. -/
def alloc_approved_c
    (pool_count max_per_pool total_open max_open : Nat) (finite_ok : Bool)
    (proposed_c cap_c exposure_c : Nat) : Bool :=
  !decide (max_per_pool ≤ pool_count) &&
    (!decide (max_open ≤ total_open) &&
      (finite_ok && decide (0 < min proposed_c (alloc_headroom_c cap_c exposure_c))))

/-- The approved deposit in cents: proposed capped to headroom, or 0 on any
rejection branch (TS returns `adjustedDepositUsd: 0` for every reject). -/
def alloc_adjusted_c
    (pool_count max_per_pool total_open max_open : Nat) (finite_ok : Bool)
    (proposed_c cap_c exposure_c : Nat) : Nat :=
  match alloc_approved_c pool_count max_per_pool total_open max_open finite_ok
      proposed_c cap_c exposure_c with
  | true => min proposed_c (alloc_headroom_c cap_c exposure_c)
  | false => 0

/-! ## AX-P: risk gate 6 position-size check (`checkPositionSizeGate`)

Branches in TS order for an applicable ENTER (host projects `applies` =
action==ENTER; `finite_ok` = size, portfolio and
aggregate pool exposure finite — pct excluded, as coded): a zero size
rejects FIRST (TS rejects it even when the floor is 0), then size < floor
rejects (before the finite check), then size ≤ headroom approves
unchanged, then headroom == 0 rejects, then a headroom below the floor
dust-rejects, else approves clamped to headroom. Headroom reuses
`alloc_headroom_c`; the verdict does NOT delegate to
`alloc_approved_c`/`alloc_adjusted_c` (those reject min(proposed,
headroom) ≤ 0 with no floor/dust legs, and include pct in their finite
check). Not mirrored: the pct
multiplication behind `cap_c` (host-computed cents, as in AX-O) and a
non-finite pct/floor, whose TS comparisons fall through to an adjusted
approval — Nat cents cannot represent that. -/

/-- Gate-6 verdict: 0 approve unchanged, 1 approve adjusted to headroom,
2 reject (zero size / floor / non-finite / filled cap / dust clamp, in TS
order). -/
def size_gate_c
    (applies finite_ok : Bool) (size_c floor_c cap_c exposure_c : Nat) : Nat :=
  match applies with
  | false => 0
  | true =>
      match size_c with
      | 0 => 2
      | s + 1 =>
          match (decide (s + 1 < floor_c), finite_ok) with
          | (true, _) => 2
          | (false, false) => 2
          | (false, true) =>
              match decide (s + 1 ≤ alloc_headroom_c cap_c exposure_c) with
              | true => 0
              | false =>
                  match alloc_headroom_c cap_c exposure_c with
                  | 0 => 2
                  | h + 1 =>
                      match decide (h + 1 < floor_c) with
                      | true => 2
                      | false => 1

/-- Effective size in cents: the proposed size when unchanged, the
headroom when adjusted, 0 on any rejection (TS carries no adjusted size
on reject or unchanged outcomes). -/
def size_gate_adjusted_c
    (applies finite_ok : Bool) (size_c floor_c cap_c exposure_c : Nat) : Nat :=
  match size_gate_c applies finite_ok size_c floor_c cap_c exposure_c with
  | 0 => size_c
  | 1 => alloc_headroom_c cap_c exposure_c
  | _ => 0

/-! ## Supervised-proposal hold (agent runtime overlay)

Ported from `shouldHoldForSupervisedApproval` in `engine/program.ts`:
supervised mode holds an ENTER/REBALANCE until a human-approved proposal has
been applied. Deterministic EXITs and no-op HOLDs are never held, and
autonomous mode never holds. -/

/-- Agent proposal modes (`AgentProposalMode` in `engine/types.ts`). -/
inductive ProposalMode where
  | autonomous
  | supervised
deriving DecidableEq, Repr

/-- Decision actions (`ActionType` in `engine/types.ts`). -/
inductive Action where
  | ENTER
  | REBALANCE
  | EXIT
  | HOLD
deriving DecidableEq, Repr

/-- Supervised-proposal hold: true iff mode is supervised AND no approved
proposal has been applied AND the action deploys or reshapes capital
(ENTER/REBALANCE). EXIT is never held; HOLD is never held; autonomous never
holds. -/
def supervisedHold (mode : ProposalMode) (approvedApplied : Bool) (action : Action) : Bool :=
  match mode, approvedApplied, action with
  | .supervised, false, .ENTER => true
  | .supervised, false, .REBALANCE => true
  | _, _, _ => false
/-! ## AX-X: winner/dip scale-in triggers + consecutive-loss breaker

Ported from `engine/launch-position.ts` (`shouldScaleInWinner`,
`shouldScaleInRunner`) and the streak leg of
`engine/pool-pnl-kill-switch.ts` (`findConsecutiveLossTrips`). Host
projections: prices are integer micro-units (`round(price × 1e6)` in the
parity vectors, with a common pair scale chosen so the smaller known price
still projects ≥ 1e6 — a fixed scale would round 1e-7 and 9e-8 both to 0
and erase the movement), the known flags project the TS finite-and-positive
price guards, `stepPct` is `step_num/step_den` (millionths in parity), and
consecutive-loss observations are per-pool newest-first codes
(0 unknown/non-finite OR immaterial scratch below the TS materiality floor,
which is ignored exactly like unknown — neither counts nor breaks the streak
— 1 material priced loss, 2 priced non-loss). Cross-multiplication
keeps the step comparison exact on projected integers:
rise ≥ step ⟺ current×den ≥ anchor×(den+num);
drop ≥ step ⟺ anchor×den ≥ current×den + anchor×num. -/

/-- Winner scale-in (`shouldScaleInWinner`): steps remaining AND both prices
known AND equity positive AND price rose at least one full step above the
anchor (>= is inclusive: a rise exactly equal to the step fires). -/
def winner_scale_fires
    (equity_positive anchor_known current_known : Bool)
    (steps max_steps anchor current step_num step_den : Nat) : Bool :=
  equity_positive && anchor_known && current_known &&
    decide (steps < max_steps) &&
    decide (anchor * (step_den + step_num) ≤ current * step_den)

/-- Dip scale-in (`shouldScaleInRunner`): the mirror trigger — steps
remaining AND both prices known AND price fell at least one full step below
the anchor (inclusive at the boundary). No equity condition. -/
def dip_scale_fires
    (anchor_known current_known : Bool)
    (steps max_steps anchor current step_num step_den : Nat) : Bool :=
  anchor_known && current_known && decide (steps < max_steps) &&
    decide (current * step_den + anchor * step_num ≤ anchor * step_den)

/-- Runner-lane provenance (`isRunnerLaunchEntry` in
`engine/cycle/entry-geometry.ts`): runner identity requires the runner flip
on AND a launch-mode decision AND managed-lane membership (launch scan or
market runner, host-projected as one Bool). A dip offset is deliberately NOT
an input — normal-lane TA/TP-rearm dip entries must never be stamped as
runners (issue #599). -/
def runner_provenance (mode_enabled is_launch managed : Bool) : Bool :=
  mode_enabled && is_launch && managed

/-- Scale-in band leg (`scaleInBandLeg` in `engine/launch-position.ts`) as
a code: 0 = tokenY only (band wholly at/below the active bin,
`upper ≤ active` — the SDK's depositOnlyY regime with favorX=false,
including a band whose upper edge touches the active bin), 1 = tokenX only
(wholly above, `active < lower`, depositOnlyX), 2 = both legs (straddling).
Bins are signed Int. -/
def scale_in_band_side_c (lower upper active : Int) : Nat :=
  if decide (upper ≤ active) then 0
  else if decide (active < lower) then 1
  else 2

/-- TokenX share (cents) of a scale-in top-up (`scaleInTopUpLegUsd`):
below-band funds tokenY only (0 here), above-band tokenX only (all here),
straddling splits evenly with floor division (the odd cent rides tokenY,
mirroring the TS `top - top/2` remainder). -/
def scale_in_topup_x_c (side top_c : Nat) : Nat :=
  match side with
  | 0 => 0
  | 1 => top_c
  | _ => top_c / 2

/-- TokenY share (cents) of a scale-in top-up: the complement of
`scale_in_topup_x_c`, so the two legs always sum to the full top-up and a
below-market band's capital lands entirely in the leg the SDK consumes
(issue #600). -/
def scale_in_topup_y_c (side top_c : Nat) : Nat :=
  match side with
  | 0 => top_c
  | 1 => 0
  | _ => top_c - top_c / 2

/-- Priced-loss streak length over newest-first observation codes: unknowns
(0) are filtered BEFORE counting — a NULL/non-finite close neither counts
toward the streak nor breaks it (the TS valued-only invariant) — then the
prefix of priced losses (1) is taken; the first priced non-loss (2, a win
or flat ≥ 0) ends the streak. Anything other than 0/1 also ends it, as a
non-loss does. -/
def consec_streak (obs : List Nat) : Nat :=
  ((obs.filter fun c => c != 0).takeWhile fun c => c == 1).length

/-- Consecutive-loss trip: `max_losses ≤ 0` disables the breaker (host
projects a floored TS config to Nat, so ≤ 0 arrives as 0); otherwise trips
iff the newest-first priced-loss streak reaches the configured count. -/
def consec_trip (max_losses : Nat) (obs : List Nat) : Bool :=
  decide (0 < max_losses) && decide (max_losses ≤ consec_streak obs)

/-- Low-yield exit cooldown in ms, matching `computeLowYieldCooldownMs`:
`enabled = false` or unknown density (`density_known = false`) returns the
static `oor_ms`; an inverted/collapsed band (`high ≤ low`) or a floor not
strictly below static (`oor_ms ≤ min_ms`) also returns `oor_ms` (never
normalize/swap the band); at/above `high` returns `min_ms`; at/below `low`
returns `oor_ms`; between interpolates linearly, floored. Densities share the
same integer unit (e.g. millionths of fee/TVL per day, host-projected). -/
def cooldown_low_yield_ms
    (enabled density_known : Bool)
    (density oor_ms min_ms high low : Nat) : Nat :=
  if !enabled || !density_known then oor_ms
  else if high ≤ low || oor_ms ≤ min_ms then oor_ms
  else if high ≤ density then min_ms
  else if density ≤ low then oor_ms
  else oor_ms - ((density - low) * (oor_ms - min_ms)) / (high - low)

/-- Exit cooldown duration in ms, matching `computeCooldownForExit`: OOR exits
escalate from `oor_ms` to `repeat_ms` once `consecutive_oor_exits + 1` reaches
`max_exits` (zero threshold escalates immediately, as in TS); low-yield exits
use the fee-density band. -/
def cooldown_ms
    (is_oor : Bool) (consecutive_oor_exits : Nat)
    (oor_ms repeat_ms max_exits : Nat)
    (fee_density_enabled density_known : Bool)
    (density min_ms high low : Nat) : Nat :=
  match is_oor with
  | true =>
      if max_exits ≤ consecutive_oor_exits + 1 then repeat_ms else oor_ms
  | false =>
      cooldown_low_yield_ms fee_density_enabled density_known density oor_ms min_ms high low

/-- Exit cooldown floored at the same-pool re-entry churn throttle
(`MIN_REENTRY_COOLDOWN_MS`), matching `applyMinReentryFloor` in
`engine/cooldown.ts` (shared by live `live-pool-signals.ts` and replay
`ops/backtest/cooldowns.ts`): a trigger-derived duration below `min_reentry_ms`
is raised to the floor, a longer trigger duration governs. -/
def cooldown_min_reentry_floor (trigger_ms min_reentry_ms : Nat) : Nat :=
  max trigger_ms min_reentry_ms

/-- Win-aware re-entry cooldown (`resolveReentryCooldownMs` in
`engine/cooldown.ts`): an eligible verified profitable win uses
`min win_ms min_reentry_ms` (capped at the generic floor, never lengthened);
an ineligible / loss / unknown-PnL exit falls back to the full floor. The host
projects exit-tag eligibility and the realized-net floor comparison into
`eligible`. -/
def cooldown_win_reentry_ms (eligible : Bool) (win_ms min_reentry_ms : Nat) : Nat :=
  if eligible then min win_ms min_reentry_ms else min_reentry_ms

/-- The `consecutive_oor_exits` value an exit persists (`nextOorExitCount`):
only an OOR exit advances the escalation counter; low-yield preserves it. -/
def next_oor_exit_count (is_oor : Bool) (existing : Nat) : Nat :=
  match is_oor with
  | true => existing + 1
  | false => existing

/-- Pool cooldown horizon merge (`mergePoolCooldown`): every persisted write
(exit cooldown, breaker/kill-switch arm) keeps the longer horizon so an active
cooldown can never be shortened. -/
def cooldown_merge_until (existing candidate : Nat) : Nat :=
  max existing candidate

/-- Pool cooldown OOR-counter merge (`mergePoolCooldown`): every persisted
write keeps the larger escalation count. -/
def cooldown_merge_oor_count (existing candidate : Nat) : Nat :=
  max existing candidate

/-- Pool cooldown REASON merge (`mergePoolCooldown`): the stored reason follows
the WINNER of the horizon merge, so a horizon TIE keeps the reason already
persisted. Two positions exiting one pool in one cycle can land on the same
duration (a low-yield exit with no measured fee density falls back to the
static OOR duration); relabelling an active OOR cooldown as low-yield there
would erase the escalation history the merge exists to protect. `true` = keep
the existing reason. -/
def cooldown_merge_keeps_existing_reason (existing candidate : Nat) : Bool :=
  decide (candidate ≤ existing)

/-- Observable pin: the runaway fee/IL evolution pins to the ceiling. -/
def main_pin : Nat := clamp_thr 1392 30 300

/-! ## Rebalance crystallization debit, launch take-profit, directional +
reshape gates

Money in whole US CENTS (Nat), fractions in BPS (10000 = 100%). Nat division
floors and subtraction saturates, matching the TS `Math.max(…, 0)` floors.
Host projections: `crystallized` is `max(0, hodlValueUsd − currentValueUsd)`
when entry legs are known, else 0 (cents); `factorBps` is clamped 0..20000
by the host (10000 = 1× default). The recovery-force rebalance path bypasses
the configured minimum-benefit floor, but only when adjusted forward carry is
strictly positive — modeled by `rebalanceForceOk` below (the probability
comparison itself is host-side). -/

/-- Adjusted rebalance benefit: net minus the crystallization debit
`factorBps × crystallized / 10000` (floored division, saturating
subtraction — a debit at/above `net` floors the benefit at 0). -/
def adjustedRebalanceBenefitCents (net factorBps crystallized : Nat) : Nat :=
  net - (factorBps * crystallized) / 10000

/-- Benefit gate: the rebalance is allowed iff the adjusted benefit is
STRICTLY above `minBenefit`. -/
def rebalanceBenefitOk (net factorBps crystallized minBenefit : Nat) : Bool :=
  decide (minBenefit < adjustedRebalanceBenefitCents net factorBps crystallized)

/-- Recovery-force rebalance guard: the recovery-force path may bypass the
configured minimum-benefit floor, but ONLY when adjusted forward carry is
strictly positive (`0 < netBenefit`). Non-positive carry must fall through to
HOLD/EXIT instead of forcing a negative-EV recenter. `forceEligible` is the
host's `recoveryProb <= forceThreshold`; negative TS benefits saturate to 0
here and therefore never force. -/
def rebalanceForceOk (netBenefit : Nat) (forceEligible : Bool) : Bool :=
  forceEligible && decide (0 < netBenefit)

/-- Launch equity take-profit. TS: `equityUsd = currentValueUsd +
cumulativeFeesUsd + cumulativeRewardsUsd − depositedUsd` fires iff
`thresholdBps > 0 AND equityUsd × 10000 ≥ thresholdBps × depositedUsd`
(deposited > 0 required). Adding the basis to both sides gives the exact
Nat form below with `proceeds = current + fees + rewards` (cents, Nat —
a negative equity is simply `proceeds < basis` and never fires): fires iff
threshold and basis are positive AND
`proceeds × 10000 ≥ basis × (10000 + threshold)`. The inclusive `≥` makes
equity exactly at the threshold fire. -/
def launchTpTriggered (proceeds basis thresholdBps : Nat) : Bool :=
  decide (0 < thresholdBps) && decide (0 < basis) &&
    decide (basis * (10000 + thresholdBps) ≤ proceeds * 10000)

/-- SOL-denominated daily-drawdown gate (bps quantization of the TS helper
`solDailyDrawdownBreached` in engine/sol-equity.ts). `baseline`/`current`
are SOL equity in milli-SOL (Nat); `thresholdBps` is the configured percent
threshold × 100. Breached iff the gate is enabled AND the SOL figure is
known AND the threshold is positive AND the baseline is positive AND the
current value is below the baseline by at least the threshold share:
`current < baseline` AND `(baseline − current) × 10000 ≥ baseline ×
thresholdBps` (inclusive boundary, mirroring the TS `≥`). Unknown SOL
equity (no live price / no seeded baseline) is `known = false` and never
breaches; the USD gate is a separate predicate and is unaffected. -/
def solDailyDrawdownBreached (baseline current thresholdBps : Nat)
    (enabled known : Bool) : Bool :=
  enabled && known && decide (0 < thresholdBps) && decide (0 < baseline) &&
    decide (current < baseline) &&
    decide (baseline * thresholdBps ≤ (baseline - current) * 10000)

/-- Directional rebalance gate. `dir` is a Nat code (0 = both, 1 = up,
2 = down — the host passes only these); `delta` is signed: recommended
center minus position center, in bins. Both always passes; up needs
`delta ≥ 0`; down needs `delta ≤ 0` (a centered reshape, delta = 0, passes
every direction). Unknown codes fall through to the both case. -/
def rebalanceDirectionOk (dir : Nat) (delta : Int) : Bool :=
  match dir with
  | 1 => decide (0 ≤ delta)
  | 2 => decide (delta ≤ 0)
  | _ => true

/-- Reshape trigger: due iff the position is in range AND a positive
trigger is configured (`triggerBins = 0` disables the reshape entirely)
AND the drift from the anchor has reached the trigger (inclusive). -/
def reshapeDue (driftBins triggerBins : Nat) (inRange : Bool) : Bool :=
  inRange && decide (0 < triggerBins) && decide (triggerBins ≤ driftBins)

/-- Entry range/deposit side compatibility (mirrors
`resolveEntryRangeSupport` in engine/entry-range-guard.ts). Mode is a Nat
code: 1 = forced single-sided Y (below-market dip band: every bin must sit
strictly below the active bin because bins below market hold Y), 2 = forced
single-sided X (above-market band: strictly above active), 3 = balance-driven
single-sided Y (active above the lower bin), 4 = single-sided X (active below
the upper bin), anything else = two-sided (active strictly inside). Field
incident 2026-12-15: forced X into a range wholly below active landed 0/0
on-chain and created phantom empty positions. -/
def entryRangeCompatible (mode : Nat) (active lower upper : Int) : Bool :=
  match mode with
  | 1 => decide (upper < active)
  | 2 => decide (active < lower)
  | 3 => decide (lower < active)
  | 4 => decide (active < upper)
  | _ => decide (lower < active) && decide (active < upper)

/-! ## Raydium paper-only CLMM lane

Ported from `engine/raydium-paper-service.ts` (paper simulation only; this
lane never signs or submits anything) plus its host gate in
`engine/program.ts` (`refreshRaydiumPaperLane`) and the close-cost model in
`engine/fee-capture.ts` (`paperCloseCostsUsd`, constants in
`CLOSE_COST_MODEL`). Money is whole US CENTS (Nat), fractions in BPS
(10000 = 100%), ages in milliseconds (exit) or hundredths of a day (close
costs). Host projections follow the existing kernels: a TS null / non-finite /
negative numeric field projects to the corresponding `known`/`positive`
Bool = false with Nat 0 (so a rejection in TS stays a rejection here for the
non-negative configured floors), and the host rounds money/APR/age to the
units above before probing.

Quantization: the close-cost composition floors each term (Nat division),
while TS sums unrounded floats and the parity harness rounds the total to
cents — the kernels agree exactly on the parity vectors (chosen on exact
divisions) and can differ by a cent or two off them; the realized identity
below therefore takes `close_c` as the host's cent value (from the real
`paperCloseCostsUsd` / `evaluateRaydiumPaperExit` figure in parity vectors).
The exit thresholds cross-multiply exactly, and TS applies the same
precision-aware inclusive comparison (an equity exactly on the stop-loss /
take-profit line fires in both), pinned by the boundary parity vectors. -/

/-- Lane gate (`refreshRaydiumPaperLane`, program.ts): the paper-only Raydium
lane runs iff it is enabled AND paper trading is on. Disabled, or live mode,
never runs — both flags are required. -/
def raydium_paper_runs (enabled paper : Bool) : Bool := enabled && paper

/-- Candidate admission (`isRaydiumPaperCandidate` =
`hasValidClmmAdmission && meetsPaperMarketFloors`): CLMM venue AND positive
price / tick spacing / fee rate AND positive 24h volume AND known fee APR at
or above its floor AND known pool age at or above its floor AND TVL at or
above its floor. Money in cents, fee APR in hundredths of a percent, age in
hundredths of an hour; floors share the units of their value. The host
projects each TS `finitePositive` guard to its Bool and a null fee APR / age
to `fee_apr_known` / `age_known` = false. -/
def raydium_candidate_admitted
    (is_clmm price_pos tick_pos fee_rate_pos volume_pos fee_apr_known age_known : Bool)
    (tvl fee_apr age tvl_floor fee_apr_floor age_floor : Nat) : Bool :=
  is_clmm && price_pos && tick_pos && fee_rate_pos && volume_pos && fee_apr_known &&
    age_known && decide (tvl_floor ≤ tvl) && decide (fee_apr_floor ≤ fee_apr) &&
    decide (age_floor ≤ age)

/-- Exit precedence (`evaluateRaydiumPaperExit`): a closed position never
exits again (0 = hold/null); otherwise stop-loss (1) wins over take-profit
(2), which wins over the timebox (3); no hit holds (0). The host projects the
three TS float threshold comparisons to hit Bools for this kernel; the
cent-exact thresholds live in `raydium_exit_c` below. -/
def raydium_exit_reason (closed sl_hit tp_hit time_hit : Bool) : Nat :=
  match closed, sl_hit, tp_hit, time_hit with
  | true, _, _, _ => 0
  | false, true, _, _ => 1
  | false, false, true, _ => 2
  | false, false, false, true => 3
  | false, false, false, false => 0

/-- Stop-loss hit in cents/bps: `equity ≤ deposited × (1 − stop)`, i.e.
`equity × 10000 ≤ deposited × (10000 − stop_bps)` (inclusive). A stop above
100% makes the TS threshold negative, which a non-negative equity can never
reach, so it never fires here either. -/
def raydium_sl_hit (equity_c deposited_c stop_bps : Nat) : Bool :=
  decide (stop_bps ≤ 10000) && decide (equity_c * 10000 ≤ deposited_c * (10000 - stop_bps))

/-- Full paper exit (`evaluateRaydiumPaperExit`) in cents/bps/ms: ineligible
(zero deposit — TS `finitePositive(depositedUsd)` fails, or already closed)
holds; otherwise the exact stop-loss / take-profit / timebox thresholds in
TS order. `equity_c` is the host's `currentValue + cumulativeFees` (each
already floored at 0 in TS), `age_ms` the host's `max(now − openedAt, 0)`. -/
def raydium_exit_c
    (closed : Bool) (equity_c deposited_c stop_bps tp_bps age_ms max_hold_ms : Nat) : Nat :=
  match decide (0 < deposited_c) with
  | false => 0
  | true =>
      raydium_exit_reason closed (raydium_sl_hit equity_c deposited_c stop_bps)
        (decide (deposited_c * (10000 + tp_bps) ≤ equity_c * 10000))
        (decide (max_hold_ms ≤ age_ms))

/-- Modeled close costs in cents (`paperCloseCostsUsd` with the lane's
`CLOSE_COST_MODEL`): a two-swap round trip on the size plus two txs, harvest
cost over the holding period, and conversion on gross fees — each term
floored by Nat division (see the quantization note above). A zero size is
unmeasurable and costs 0 (TS returns 0; negative sizes project to 0).
`age_hundredths` is age in hundredths of a day, `harvest_c` the per-day
harvest cost in cents, `tx_milli_c` one tx cost in millicents (thousandths
of a cent; the lane's $0.001 is 100). -/
def raydium_close_costs_c
    (size_c fees_c age_hundredths harvest_c swap_bps conversion_bps tx_milli_c : Nat) : Nat :=
  match size_c with
  | 0 => 0
  | _ + 1 =>
      ((2 * swap_bps * size_c) / 10000 + (2 * tx_milli_c) / 1000) +
        ((harvest_c * age_hundredths) / 100 + (conversion_bps * fees_c) / 10000)

/-- Paper realized gain in cents: `value + fees − deposited − closeCosts`
(`computeRealizedPnlUsd` minus `paperCloseCostsUsd`, as in
`evaluateRaydiumPaperExit`), floored at 0 by saturating subtraction. -/
def raydium_realized_gain_c (value_c fees_c close_c deposit_c : Nat) : Nat :=
  (value_c + fees_c) - (close_c + deposit_c)

/-- Paper realized loss magnitude in cents: the mirror shortfall. Exactly one
of gain/loss is non-zero; a loss is never clamped away on this side. -/
def raydium_realized_loss_c (value_c fees_c close_c deposit_c : Nat) : Nat :=
  (close_c + deposit_c) - (value_c + fees_c)

/-! ## Orca paper-only Whirlpool lane

Ported from `engine/orca-paper-service.ts` (paper simulation only; this
lane never signs or submits anything) plus its host gate in
`engine/program.ts` (`scheduleOrcaPaperRefresh`) and the same close-cost model
as the Raydium lane (`paperCloseCostsUsd`, constants in `CLOSE_COST_MODEL`).
The bookkeeping is intentionally identical to the Raydium lane (paper-only
gate, one-open-per-pool, slot cap, signed realized cash, close-cost
identity, exit precedence); the Whirlpool-specific admission adds known
decimals, positive active liquidity, and the Orca warning/blocked fail-closed
flag. Quantization and projection conventions match the Raydium section. -/

/-- Lane gate (`scheduleOrcaPaperRefresh` + `refreshOrcaPaperLane`, program.ts): the paper-only Orca lane
runs iff it is enabled AND paper trading is on. -/
def orca_paper_runs (enabled paper : Bool) : Bool := enabled && paper

/-- Candidate admission (`isOrcaPaperCandidate` = `hasValidWhirlpoolAdmission
&& meetsPaperMarketFloors`): Whirlpool venue AND positive price / tick
spacing AND known current tick AND usable fee rate AND both decimals known
AND positive active liquidity AND no Orca safety flag AND positive 24h
volume AND known fee APR/age at or above their floors AND TVL at or above
its floor. The host projects the TS guards to Bools (a null fee APR/age/
tick/decimals or non-positive active liquidity projects to false). -/
def orca_candidate_admitted
    (is_whirlpool price_pos tick_pos tick_known fee_rate_pos decimals_known liq_pos safe
      volume_pos fee_apr_known age_known : Bool)
    (tvl fee_apr age tvl_floor fee_apr_floor age_floor : Nat) : Bool :=
  is_whirlpool && price_pos && tick_pos && tick_known && fee_rate_pos && decimals_known &&
    liq_pos && safe && volume_pos && fee_apr_known &&
    age_known && decide (tvl_floor ≤ tvl) && decide (fee_apr_floor ≤ fee_apr) &&
    decide (age_floor ≤ age)

/-- DLMM Pro paper candidate admission (`isDlmmProPaperCandidate` incl. the
#1193 age cap, SOL-quote, short-window volume/fee-TVL floors, launchpad and
fee-scheduler filters). Values/floors reuse the clmm-paper integer grid:
TVL in cents, fee APR in hundredths, age in seconds, percentages in ppm.
Venue selector: 2 = DLMM Pro (`VENUE_DLMM_PRO`). -/
def clmm_dlmm_pro_candidate_admitted
    (venue : Nat)
    (is_venue price_pos tick_pos tick_int decimals_known schedule_known
      is_active eligible activation_known breaker_clear actions_clear safe
      tvl_known volume_pos fee_apr_known age_known sol_quote sol_quote_only
      volume30m_known fee_tvl30m_known fee_tvl1h_known base_fee_known
      launchpad_present require_launchpad has_fee_scheduler require_fee_scheduler : Bool)
    (tvl_cents fee_apr_hundredths age_seconds volume30m_cents fee_tvl30m_ppm
      fee_tvl1h_ppm base_fee_ppm now_ms activation_ms
      min_tvl_cents min_fee_apr_hundredths min_pool_age_seconds max_pool_age_seconds
      min_volume30m_cents min_fee_tvl30m_ppm min_fee_tvl1h_ppm min_base_fee_ppm : Nat) : Bool :=
  decide (venue = 2) && is_venue && price_pos && tick_pos && tick_int && decimals_known &&
    schedule_known && is_active && eligible && activation_known &&
    decide (activation_ms ≤ now_ms) && breaker_clear && actions_clear && safe &&
    tvl_known && volume_pos && fee_apr_known && age_known &&
    decide (min_tvl_cents ≤ tvl_cents) &&
    decide (min_fee_apr_hundredths ≤ fee_apr_hundredths) &&
    decide (min_pool_age_seconds ≤ age_seconds) &&
    (decide (max_pool_age_seconds = 0) || decide (age_seconds ≤ max_pool_age_seconds)) &&
    (!sol_quote_only || sol_quote) &&
    (decide (min_volume30m_cents = 0) ||
      (volume30m_known && decide (min_volume30m_cents ≤ volume30m_cents))) &&
    (decide (min_fee_tvl30m_ppm = 0) ||
      (fee_tvl30m_known && decide (min_fee_tvl30m_ppm ≤ fee_tvl30m_ppm))) &&
    (decide (min_fee_tvl1h_ppm = 0) ||
      (fee_tvl1h_known && decide (min_fee_tvl1h_ppm ≤ fee_tvl1h_ppm))) &&
    (decide (min_base_fee_ppm = 0) ||
      (base_fee_known && decide (min_base_fee_ppm ≤ base_fee_ppm))) &&
    (!require_launchpad || launchpad_present) &&
    (!require_fee_scheduler || has_fee_scheduler)

/-- Max-hold timebox predicate (`ageMs ≥ maxHoldMs`, inclusive). -/
def clmm_timebox_hit (age_ms max_hold_ms : Nat) : Bool :=
  decide (max_hold_ms ≤ age_ms)

def dlmm_pro_timebox_hit (age_ms max_hold_ms : Nat) : Bool :=
  clmm_timebox_hit age_ms max_hold_ms

/-- Exit precedence (`evaluateOrcaPaperExit`): closed never exits (0);
stop-loss (1) > take-profit (2) > timebox (3); no hit holds (0). -/
def orca_exit_reason (closed sl_hit tp_hit time_hit : Bool) : Nat :=
  match closed, sl_hit, tp_hit, time_hit with
  | true, _, _, _ => 0
  | false, true, _, _ => 1
  | false, false, true, _ => 2
  | false, false, false, true => 3
  | false, false, false, false => 0

/-- Stop-loss hit in cents/bps (inclusive), mirroring `raydium_sl_hit`. -/
def orca_sl_hit (equity_c deposited_c stop_bps : Nat) : Bool :=
  decide (stop_bps ≤ 10000) && decide (equity_c * 10000 ≤ deposited_c * (10000 - stop_bps))

/-- Full paper exit (`evaluateOrcaPaperExit`) in cents/bps/ms. -/
def orca_exit_c
    (closed : Bool) (equity_c deposited_c stop_bps tp_bps age_ms max_hold_ms : Nat) : Nat :=
  match decide (0 < deposited_c) with
  | false => 0
  | true =>
      orca_exit_reason closed (orca_sl_hit equity_c deposited_c stop_bps)
        (decide (deposited_c * (10000 + tp_bps) ≤ equity_c * 10000))
        (decide (max_hold_ms ≤ age_ms))

/-- Modeled close costs in cents (`paperCloseCostsUsd` with the lane's
`CLOSE_COST_MODEL`), floored per term by Nat division. -/
def orca_close_costs_c
    (size_c fees_c age_hundredths harvest_c swap_bps conversion_bps tx_milli_c : Nat) : Nat :=
  match size_c with
  | 0 => 0
  | _ + 1 =>
      ((2 * swap_bps * size_c) / 10000 + (2 * tx_milli_c) / 1000) +
        ((harvest_c * age_hundredths) / 100 + (conversion_bps * fees_c) / 10000)

/-- Paper realized gain in cents (saturating): `value + fees − costs − deposit`. -/
def orca_realized_gain_c (value_c fees_c close_c deposit_c : Nat) : Nat :=
  (value_c + fees_c) - (close_c + deposit_c)

/-- Paper realized loss magnitude in cents: the mirror shortfall. -/
def orca_realized_loss_c (value_c fees_c close_c deposit_c : Nat) : Nat :=
  (close_c + deposit_c) - (value_c + fees_c)
/-- Live-execution gate (`evaluateVenueLiveGate` in engine/venue-execution.ts,
as wired by `raydiumLiveGateFromConfig`): a live Raydium CLMM action runs
iff the operator flag is on AND paper trading is off AND a wallet is present
AND an SDK execution port is available. Every precondition is required;
any failure refuses before any venue call. -/
def raydium_live_runs (enabled paper wallet port : Bool) : Bool :=
  enabled && decide (paper = false) && wallet && port

/-- Close sequencing (adapter `closePosition`): the NFT close (burn) is
sequenced only after the liquidity decrease has landed. Projected bools:
`decreased` = full-liquidity decrease confirmed, `closed` = NFT close
attempted/booked. -/
def raydium_close_after_decrease (decreased closed : Bool) : Bool :=
  decide (closed = false) || decreased

/-! ## Multi-venue capability, embedded-fee accounting, exit locks, unknown metrics

Ported from the 2026-12-15 multi-venue expansion ADR invariants:
`engine/venue.ts` capability fail-closed behavior, embedded-fee LP-token
accounting (fees inside withdrawal must not be credited twice), DAMM v2
locked/partial exits never booked closed, and unknown metrics failing closed
at ENTER gates while never driving mark-based exits. -/

/-- Venue capability: atomic rebalance requires BOTH a ranged venue and an
atomic-rebalance-capable venue. Constant-product venues project ranged=false
and non-atomic venues project atomic=false, so both fail closed. -/
def venue_can_rebalance (ranged : Bool) (atomic : Bool) : Bool :=
  ranged && atomic

/-- Venue capability: range selection is available only for ranged venues;
constant-product venues have no range concept and fail closed. -/
def venue_can_select_range (ranged : Bool) : Bool := ranged

/-- Unknown/unregistered venue (no registry match) fails closed: capability
admission requires the venue to be known and never defaults to DLMM. -/
def venue_capability_known (known : Bool) (capability : Bool) : Bool :=
  known && capability

/-- Prior-fee credit by venue fee-accounting mode. Embedded-fee venues
(fungible LP redemption) already carry accrued fees inside the withdrawal
value, so only explicit claimed fees are credited; claimable-fee venues credit
embedded-free accrual plus explicit claims. -/
def prior_fee_credit (embedded : Bool) (embeddedFees : Nat) (claimedFees : Nat) : Nat :=
  if embedded then claimedFees else claimedFees + embeddedFees

/-- Realized gain under venue-aware fee accounting: embedded fees are never
added again on top of a withdrawal that already includes them. -/
def venue_realized_gain_c
    (embedded : Bool) (gross_c overhead_c embedded_fees_c claimed_fees_c rewards_c
      deposit_c : Nat) : Nat :=
  realized_gain_c gross_c overhead_c
    (prior_fee_credit embedded embedded_fees_c claimed_fees_c) rewards_c deposit_c

/-- Close-booking gate: a position can be marked closed only when exit is not
blocked (locked/vesting/permanent-locked) AND no liquidity remains. DAMM v2
`removeAllLiquidity` leaves the position open when liquidity is locked or
partial; `closePosition` requires zero liquidity. -/
def position_closable (exitBlocked : Bool) (liquidityRemaining : Bool) : Bool :=
  !exitBlocked && !liquidityRemaining

/-- Booked-closed predicate: mirrors `position_closable`; locked or partially
withdrawn positions are never booked closed. -/
def booked_closed (exitBlocked : Bool) (liquidityRemaining : Bool) : Bool :=
  position_closable exitBlocked liquidityRemaining

/-- ENTER gate on an optional metric: unknown metrics fail closed (never admit
ENTER); only a known metric that passes admits. -/
def enter_gate (metricKnown : Bool) (metricPasses : Bool) : Bool :=
  metricKnown && metricPasses

/-- Mark-dependent EXIT trigger: an unknown metric/mark never fires a
mark-based exit (unknown values must not drive exits). -/
def mark_exit_fires (metricKnown : Bool) (exitCondition : Bool) : Bool :=
  metricKnown && exitCondition

/-! ## Paper-only SOL deep-bid research lane

`engine/sol-bid-research.ts`: paper-only gate, band width feasibility, fill
evidence, and single-exit-leg close costs (quote SOL is never swapped). -/

/-- Paper-only SOL deep-bid research lane: runs only when explicitly enabled
AND the process is in paper trading. -/
def sol_bid_research_active (enabled paperTrading : Bool) : Bool :=
  enabled && paperTrading

/-- A deep bid band is width-feasible only for a positive required bin count
within the configured maximum. -/
def sol_bid_width_ok (required maxWidth : Nat) : Bool :=
  decide (0 < required) && decide (required ≤ maxWidth)

/-- Entry admission for the research lane: when the lane is active, a
width-infeasible band BLOCKS the entry outright — there is no fallback to
the normal entry range. Outside the research lane the band is never
consulted, so admission is unaffected. -/
def sol_bid_entry_admitted (researchActive bandOk : Bool) : Bool :=
  !researchActive || bandOk

/-- Paper fill evidence: band touched/gapped below the upper edge, positive
booked fees, or a positive in-range snapshot since the current anchor. -/
def sol_bid_fill_evidence (in_band feesPositive observed : Bool) : Bool :=
  in_band || feesPositive || observed

/-- SOL deep-bid paper close costs in cents: ONE exit swap leg on the acquired
token-X value (quote SOL is never swapped) plus two txs, harvest over age, and
conversion on gross fees. Zero/unmeasurable size costs 0. Mirrors
`solBidPaperCloseCostsUsd` with cent quantization. -/
def sol_bid_close_cost_c
    (size_c x_leg_c fees_c age_hundredths harvest_c exit_swap_bps conversion_bps
      tx_milli_c : Nat) : Nat :=
  match size_c with
  | 0 => 0
  | _ + 1 =>
      ((exit_swap_bps * x_leg_c) / 10000 + (2 * tx_milli_c) / 1000) +
        ((harvest_c * age_hundredths) / 100 + (conversion_bps * fees_c) / 10000)

/-! ## Support-anchored asymmetric range lane (paper-first)

`engine/support-range.ts`: paper-only gate, fail-closed widening predicate,
support-invalidation/timebox lifecycle exit, and the inclusive width invariant
(two-bin active margin on each side). -/

/-- Paper-first support-range lane: runs only when explicitly enabled AND the
process is in paper trading (config load refuses the enabled+live combo). -/
def support_range_active (enabled paperTrading : Bool) : Bool :=
  enabled && paperTrading

/-- Extended-band widening: disabled never widens; a known extreme-peak TA
signal widens; tiny support values are ignored by the caller. -/
def support_range_widen
    (enabled signal_known ta_extended_peak support_far_below : Bool) : Bool :=
  enabled && ((signal_known && ta_extended_peak) || support_far_below)

/-- Support-range lifecycle EXIT: only for an enabled lane with parsed entry
metadata; fires on anchored-support invalidation OR the paper A/B timebox. -/
def support_range_exit
    (enabled meta_known invalidated timeboxed : Bool) : Bool :=
  enabled && (meta_known && (invalidated || timeboxed))

/-- Inclusive width invariant: at least 2 bins on each side of the active bin
(SDK entry-range-guard margin) and `lower + upper + 1 ≤ maxWidth`. -/
def support_range_width_ok (lower upper maxWidth : Nat) : Bool :=
  decide (2 ≤ lower) && decide (2 ≤ upper) && decide (lower + upper + 1 ≤ maxWidth)

/-! ## Paper-only shadow hedge (#493)

Ported from `engine/hedge-model.ts`: net-after-hedge identity over signed
integer cents (Option = fail-closed unknown), paper-only activation gate,
token-quantity short sizing (no over-hedge), and the rebalance
trigger/cost pair. Quantities are integer token units and ratios are bps
(10000 = 1.0); parity vectors use exact integer divisions. -/

/-- Exact net-after-hedge identity:
`lp + hedgeRealized + hedgeUnrealized + fundingNet - hedgeCosts`.
Any missing/unknown component yields `none` (fail-closed). -/
def hedged_net_pnl_c
    (lp hedge_realized hedge_unrealized funding_net hedge_costs : Option Int) : Option Int :=
  match lp, hedge_realized, hedge_unrealized, funding_net, hedge_costs with
  | some lp, some hr, some hu, some fn, some hc => some (lp + hr + hu + fn - hc)
  | _, _, _, _, _ => none

/-- Paper-only shadow hedge gate (`hedgeShadowActive`): enabled AND paper;
live mode is always false. -/
def hedge_shadow_active (enabled paper_trading : Bool) : Bool :=
  enabled && paper_trading

/-- Target short quantity in integer token units (`computeTargetShortTokenQty`):
ratio in bps [0, 10000]; invalid (>10000) or zero ratios/quantities fail
closed to 0, and the result never exceeds the token-X quantity held. -/
def target_short_qty_no_overhedge (token_x_qty ratio_bps : Nat) : Nat :=
  if ratio_bps = 0 then 0
  else if 10000 < ratio_bps then 0
  else (token_x_qty * ratio_bps) / 10000

/-- Natural absolute difference without truncation surprises. -/
def nat_abs_diff (a b : Nat) : Nat :=
  if a ≤ b then b - a else a - b

/-- Relative short drift exceeds the band STRICTLY:
`|current - target| / max(current, target) > band_bps / 10000`
(cross-multiplied, exact in Nat; both flat is false). -/
def hedge_drift_exceeds (current target band_bps : Nat) : Bool :=
  let denom := max current target
  if denom = 0 then false
  else decide (band_bps * denom < nat_abs_diff current target * 10000)

/-- Simulated rebalance cost in cents: `notional_c × (fee_bps + slip_bps) /
10000`, floored by Nat division. -/
def hedge_trade_cost_c (notional_c fee_bps slippage_bps : Nat) : Nat :=
  (notional_c * (fee_bps + slippage_bps)) / 10000

/-- Hedge rebalance trigger (`shouldTrade`): both flat → false; drift must
strictly exceed the band; closing to zero (target = 0, current > 0) bypasses
the min-notional floor; otherwise notional ≥ min_notional_c. -/
def hedge_rebalance_trigger
    (current target mark_c band_bps min_notional_c : Nat) : Bool :=
  if current = 0 ∧ target = 0 then false
  else if !(hedge_drift_exceeds current target band_bps) then false
  else
    let notional := nat_abs_diff current target * mark_c
    if target = 0 ∧ 0 < current then true
    else decide (min_notional_c ≤ notional)

/-- Combined trigger + cost pair: `(trigger, cost_c)`, with cost 0 when no
order triggers. -/
def hedge_rebalance_cost_and_trigger
    (current target mark_c band_bps fee_bps slippage_bps min_notional_c : Nat) :
    Bool × Nat :=
  let trigger := hedge_rebalance_trigger current target mark_c band_bps min_notional_c
  let notional := nat_abs_diff current target * mark_c
  (trigger, if trigger then hedge_trade_cost_c notional fee_bps slippage_bps else 0)

/-! ## #490/#491 merged invariants: TA P&L buffer, stable fee windows,
entry-leg anchor scaling, hot-window freshness/depth, universe page size -/

/-- Legacy signed→loss projection used to relate `ta_pnl_gate_min` to
`ta_pnl_gate` at zero buffer (negative zero encodes as loss 0). -/
def ta_signed_loss_c (net_neg : Bool) (net_mag : Nat) : Nat :=
  if net_neg && decide (0 < net_mag) then net_mag else 0

/-- TA-exhaustion projected-P&L gate with a minimum-net buffer
(`taExhaustionPnlGateSatisfied`): unknown fails closed; negative net fails
closed; net magnitude ≥ min_buffer_c when non-negative passes. `net_neg`
with magnitude 0 is zero (matches the legacy `-0 >= 0`). -/
def ta_pnl_gate_min
    (known net_neg : Bool) (net_mag min_buffer_c : Nat) : Bool :=
  known && (!(net_neg && decide (0 < net_mag)) && decide (min_buffer_c ≤ net_mag))

/-- Minimum over two optional daily-fee values; `none` is unusable. -/
def option_min (a b : Option Nat) : Option Nat :=
  match a, b with
  | none, x => x
  | x, none => x
  | some x, some y => some (min x y)

/-- One fee window normalized to daily cents: ratio in hundredths of a
percent (`r = pct × 100`), TVL in cents, window day factor (48/24/12/6/2/1).
Daily cents = `r × tvl_c × factor / 10000` (floored). -/
def window_daily_c (tvl_c factor : Nat) : Option Nat → Option Nat
  | none => none
  | some r => some ((r * tvl_c * factor) / 10000)

/-- Fold a window list taking the minimum usable daily cents. -/
def stable_fold (tvl_c : Nat) : List (Nat × Option Nat) → Option Nat
  | [] => none
  | (factor, w) :: rest =>
      option_min (window_daily_c tvl_c factor w) (stable_fold tvl_c rest)

/-- Conservative daily fees (`stableDailyFeesUsd`): minimum across usable
windows (30m,1h,2h,4h,12h,24h factors 48/24/12/6/2/1), `none` when TVL is
non-positive or no window is usable. -/
def stable_daily_fees
    (tvl_c : Nat) (w30 w1h w2h w4h w12h w24h : Option Nat) : Option Nat :=
  if tvl_c = 0 then none
  else
    stable_fold tvl_c
      [(48, w30), (24, w1h), (12, w2h), (6, w4h), (2, w12h), (1, w24h)]

/-- Entry-leg anchor scaling (`scaleEntryLegsToAnchor`) in whole cents:
invalid anchor (0) or zero total legs fail closed (`none`); single-sided
zero leg stays zero and the other leg carries the anchor; otherwise scale
by floor and place the remainder on Y so the legs conserve the anchor. -/
def scale_entry_legs (x_c y_c anchor_c : Nat) : Option (Nat × Nat) :=
  let total := x_c + y_c
  if anchor_c = 0 then none
  else if total = 0 then none
  else if x_c = 0 then some (0, anchor_c)
  else if y_c = 0 then some (anchor_c, 0)
  else
    let sx := (x_c * anchor_c) / total
    let sy := anchor_c - sx
    some (sx, sy)

/-- Empty hot-window depth band (`hotWindowEmptyDepthBandReason`):
guards invalid (`false`) fail open to "not empty" as TS returns null;
`entry / minSharePct < minPoolTvl` (cross-multiplied) OR finite
maxPoolTvl < minPoolTvl makes the band mathematically empty. -/
def hot_window_depth_band_empty
    (guards_ok max_pool_present : Bool)
    (entry_c min_tvl_c max_tvl_c : Int) (share_bps : Nat) : Bool :=
  if !guards_ok then false
  else if entry_c * 10000 < min_tvl_c * (Int.ofNat share_bps) then true
  else if max_pool_present then
    if max_tvl_c < min_tvl_c then true else false
  else false

/-- Hot-window reused stats freshness (`needsHotWindowStatsRefresh`):
strict `observed + maxAge < now`; null/non-finite observed (`false`) never
refreshes. -/
def needs_hot_window_stats_refresh
    (observed_known : Bool) (observed_at now max_age : Nat) : Bool :=
  observed_known && decide (observed_at + max_age < now)

/-- Ceiling division for positive divisors. -/
def ceil_div (a b : Nat) : Nat := (a + b - 1) / b

/-- Universe fetch page size (`resolveUniversePageSize`): a positive
configured override floors/caps to [1, 1000]; otherwise derive from the
active set (~3× slots, min 150), divide by expected page requests and clamp
to the per-page depth floor [100, 1000]. -/
def resolve_universe_page_size
    (active_floor : Nat) (configured_positive : Bool) (configured_floor : Nat)
    (expected_requests_floor : Nat) : Nat :=
  if configured_positive then
    min 1000 (max 1 configured_floor)
  else
    let budget := max 150 (active_floor * 3)
    let requests := max 1 expected_requests_floor
    min 1000 (max 100 (ceil_div budget requests))

/-! ## Wave 3 / Wave 4 merged invariants (#504 / #506 / #509 / #511 / #514)

Ported from `engine/pnl.ts` (`computeTimeInRangePct`),
`engine/strategy-service.ts` (`resolveRangeHalfWidth` + the 70-bin
single-position ceiling), `engine/entry-sizing.ts`
(`computeSlotAwareEntrySizeUsd`), `engine/tx-priority.ts`
(`cappedPriorityFeeMicroLamports`), `engine/fee-capture.ts`
(`compoundAllocationHeadroomUsd` / `resolveCompoundTargetUsd`) plus the private
paper liquid-fee identity in `engine/program.ts`, `engine/execution-reality.ts`
(4-part PnL decomposition), `ops/backtest.ts`
(`rebaseAfterEconomicRebalance`, B1 equity conservation) and
`engine/token2022-screen.ts` (deterministic dangerous-extension rejection).

Quantization follows the existing conventions: money in whole US cents,
percentages in basis points of a percent (10000 = 100.00%), ratios in milli
(1000 = 1.0), time in milliseconds, bins as Nat. A TS null / non-finite /
negative numeric input projects to Nat 0 with the matching `known` / `enabled`
Bool false. Where a TS float is not exactly quantized on the vector, the
kernels floor and the TS total rounds, so the parity harness compares the
TS value rounded to the kernel's unit. -/

/-- Time-in-range percent (`computeTimeInRangePct` in engine/pnl.ts) in basis
points of a percent: the share of the position age NOT spent in the current
out-of-range stint. Unknown (zero age) is `none`; a stint at or beyond the age
floors at 0 and no stint reads full 10000. -/
def time_in_range_bps (age_ms oor_ms : Nat) : Option Nat :=
  match age_ms with
  | 0 => none
  | _ + 1 => some (((age_ms - oor_ms) * 10000) / age_ms)

/-- Meteora single-position ceiling in bins (`MAX_SINGLE_POSITION_WIDTH_BINS`
in engine/strategy-service.ts and `RANGE_WIDTH_GATE_MAX_BINS` in
engine/range-stats.ts): a wider request cannot be created in one
InitializePosition call. -/
def max_single_position_width_bins : Nat := 70

/-- Half-width the 70-bin ceiling can construct: floor((70 - 1) / 2) = 34 bins. -/
def max_single_position_half_width : Nat := (max_single_position_width_bins - 1) / 2

/-- Half-width cap (`resolveRangeHalfWidth` / `rangeWidthGateCheck`):
`min(max(1, maxFullRangeBins / 2), 34)` — the risk cap never lifts the venue
ceiling. -/
def range_half_cap (max_full_range_bins : Nat) : Nat :=
  min (max 1 (max_full_range_bins / 2)) max_single_position_half_width

/-- Adaptive multiplier in milli (`clamp(σ / 2, 0.5, 2)`); `stddev_milli` and
`ref_milli` share the milli unit. Cold start / unmeasured volatility (σ = 0)
or a zero reference falls back to 1.0 (the non-adaptive resolution), matching
the `volatilityStddev <= 0` branch. -/
def range_multiplier_milli (stddev_milli ref_milli : Nat) : Nat :=
  match stddev_milli with
  | 0 => 1000
  | _ + 1 =>
      match ref_milli with
      | 0 => 1000
      | _ + 1 => min 2000 (max 500 ((stddev_milli * 1000) / ref_milli))

/-- Round-to-nearest scaled half-width: `round(base × multiplier)`, matching
the `Math.round(effectiveBase * multiplier)` step. -/
def range_scaled_half (base mult_milli : Nat) : Nat := round_div (base * mult_milli) 1000

/-- Resolved range half-width (`resolveRangeHalfWidth`): the σ-scaled base with
the coverage floor folded into the base and re-applied to the result, pinned to
`[min(5, halfCap), halfCap]`. `coverage_half` is the host's
`halfWidthForPriceCoveragePct` projection (0 when the knob is off). -/
def range_half_width_bins
    (base stddev_milli ref_milli max_full_range_bins coverage_half : Nat) : Nat :=
  let cap := range_half_cap max_full_range_bins
  let floor := min 5 cap
  let coverage := min cap coverage_half
  let scaled := range_scaled_half (max base coverage) (range_multiplier_milli stddev_milli ref_milli)
  min cap (max floor (max coverage scaled))

/-- Total bins a symmetric half-width spans: `2 × halfWidth + 1` (the active
bin plus both sides). -/
def range_total_width_bins (half : Nat) : Nat := 2 * half + 1

/-- Slots the spendable wallet can fund (`resolveSlotsToFill`): none without
slots or spend, every remaining slot without a ticket floor, else
`min(remaining, floor(spendable / minTicket))`. -/
def slots_to_fill (spendable remaining min_ticket : Nat) : Nat :=
  if remaining = 0 || spendable = 0 then 0
  else if min_ticket = 0 then remaining
  else min remaining (spendable / min_ticket)

/-- Equal-slot size loop (`resolveEqualSlotSize`): recompute
`min(spendable / slots, cap, maxEntry)` at each slot count and drop a slot
while the ticket is below the minimum; a single remaining slot below the
ticket sizes 0. -/
def slot_size_go (spendable min_ticket cap max_entry : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 =>
      let size := min (spendable / (n + 1)) (min cap max_entry)
      if min_ticket ≤ size then size
      else if n = 0 then 0
      else slot_size_go spendable min_ticket cap max_entry n

/-- Slot-aware entry size (`computeSlotAwareEntrySizeUsd`): spendable is the
wallet net of the gas reserve, slots are the fundable ones, and the size is the
equal-slot budget capped by `cap` (per-pool allocation ∩ TVL share, projected
onto the entry ceiling when both are unbounded) ∩ `max_entry`. -/
def slot_aware_size_c
    (wallet gas_reserve remaining_slots min_ticket cap max_entry : Nat) : Nat :=
  let spendable := wallet - gas_reserve
  slot_size_go spendable min_ticket cap max_entry
    (slots_to_fill spendable remaining_slots min_ticket)

/-- Capped priority-fee price in micro-lamports
(`cappedPriorityFeeMicroLamports`): the requested price clamped to
`floor(maxFeeLamports × 1e6 / computeUnitLimit)`. A zero compute-unit limit,
cap or request disables the fee (0) through the same expression, since Nat
division by zero is 0 and `min x 0 = 0`. -/
def priority_fee_micro_lamports (cu_limit max_fee requested : Nat) : Nat :=
  min requested ((max_fee * 1000000) / cu_limit)

/-- Worst-case lamports a priority fee charges for a compute-unit limit:
`cu × price / 1e6` (floored). -/
def priority_fee_lamports (cu_limit price : Nat) : Nat := (cu_limit * price) / 1000000

/-- Remaining per-pool allocation headroom for a fee-compound top-up
(`compoundAllocationHeadroomUsd`): the cap minus aggregate pool exposure,
floored at 0. Unreadable, non-positive portfolio/pct or a non-finite exposure
projects `guards_ok = false` and fails closed to 0. -/
def compound_headroom_c (guards_ok : Bool) (portfolio_c pct_bps exposure_c : Nat) : Nat :=
  match guards_ok with
  | false => 0
  | true => (portfolio_c * pct_bps) / 10000 - exposure_c

/-- Compound top-up target (`resolveCompoundTargetUsd`): the smaller of the
claimed fees and the remaining headroom. -/
def compound_target_c (fees_c headroom_c : Nat) : Nat := min fees_c headroom_c

/-- Liquid paper fee cash (`paperLiquidFeesUsd`): claimed fees minus the
compounded share, floored at 0. Compounded fees already moved into cost basis
and current value, so crediting them again would double-count them. -/
def liquid_fee_cash_c (claimed_c compounded_c : Nat) : Nat := claimed_c - compounded_c

/-- 4-part PnL decomposition (`decomposePnl` in engine/execution-reality.ts):
`net = grossFees + ilAndLvr − slippageAndShortfall − gasAndRent`, exact in
signed whole cents. -/
def decompose_net_c (gross_c il_c slippage_c gas_c : Int) : Int :=
  gross_c + il_c - slippage_c - gas_c

/-- B1 rebase new position size (`rebaseAfterEconomicRebalance`): the post-loss
mark net of the rebalance cost, floored at 0. -/
def rebalance_new_size_c (lp_value_c cost_c : Nat) : Nat := lp_value_c - cost_c

/-- B1 mark delta: post-loss mark minus the pre-rebase size. -/
def rebalance_mark_delta_c (size_c lp_value_c : Nat) : Int :=
  (Int.ofNat lp_value_c) - (Int.ofNat size_c)

/-- B1 equity delta: new size minus the pre-rebase size — the directional loss
is realized, never re-based away. -/
def rebalance_equity_delta_c (size_c lp_value_c cost_c : Nat) : Int :=
  (Int.ofNat (rebalance_new_size_c lp_value_c cost_c)) - (Int.ofNat size_c)

/-- Post-rebase portfolio equity: pre-rebase equity plus the B1 delta, so no
capital is minted by re-centering. -/
def rebalance_post_equity_c (pre_c : Int) (size_c lp_value_c cost_c : Nat) : Int :=
  pre_c + rebalance_equity_delta_c size_c lp_value_c cost_c

/-- Token-2022 extension type numbers the screener distinguishes, matching
`ExtensionType` in @solana/spl-token. -/
def t22_transfer_fee_config : Nat := 1
def t22_default_account_state : Nat := 6
def t22_non_transferable : Nat := 9
def t22_permanent_delegate : Nat := 12
def t22_transfer_hook : Nat := 14
def t22_metadata_pointer : Nat := 18
def t22_token_metadata : Nat := 19
def t22_pausable_config : Nat := 26

/-- Per-entry Token-2022 reject decision (`validateExtension` in
engine/token2022-screen.ts). `config_unsafe` is the host-decoded payload
condition for the conditional kinds: DefaultAccountState state ≠ Initialized
(Frozen or invalid), PausableConfig paused or authority set, TransferFeeConfig
charging a fee or holding a live config authority. PermanentDelegate,
NonTransferable and TransferHook always reject; benign MetadataPointer and
TokenMetadata metadata extensions are allowed; every unsupported/unknown type
fails closed. `allow_transfer_fee` is the explicit operator opt-in, which only
exempts the TransferFeeConfig payload. -/
def token2022_entry_rejects (kind : Nat) (config_unsafe allow_transfer_fee : Bool) : Bool :=
  if kind = t22_permanent_delegate then true
  else if kind = t22_non_transferable then true
  else if kind = t22_transfer_hook then true
  else if kind = t22_default_account_state then config_unsafe
  else if kind = t22_pausable_config then config_unsafe
  else if kind = t22_transfer_fee_config then config_unsafe && !allow_transfer_fee
  else if kind = t22_metadata_pointer then false
  else if kind = t22_token_metadata then false
  else true

/-- Whole-mint TLV decision: any rejecting entry rejects the stream. -/
def token2022_tlv_rejects (entries : List (Nat × Bool)) (allow_transfer_fee : Bool) : Bool :=
  entries.any fun entry => token2022_entry_rejects entry.1 entry.2 allow_transfer_fee

/-- Fail-closed screen verdict (`screenToken2022Mint`): an undecodable account
is never safe; otherwise the stream is safe only when no entry rejects. -/
def token2022_screen_safe
    (decodable : Bool) (entries : List (Nat × Bool)) (allow_transfer_fee : Bool) : Bool :=
  decodable && !(token2022_tlv_rejects entries allow_transfer_fee)

/-! ## Stats-source comparability (drain / TVL-velocity guard)

`hasCompatibleMeasuredStatsSource` in `engine/types.ts`: two observations are
comparable only when both come from the SAME measured provider. Source ids
(host encoding, pinned by the TS parity probes in `bench/lean-parity.test.ts`):
1 = datapi, 2 = geckoterminal, and 0 = every unmeasured source (heuristic,
unknown/undefined, legacy) — the conflation is sound here because neither
kernel can distinguish unmeasured sources and both read false for all of
them. Any other id (> 2) is likewise unmeasured/fail-closed: hosts must never
emit it, but the kernel treats it as unmeasured rather than measured. A source
switch or an unknown/heuristic observation is never comparable. -/

def stats_source_measured (id : Nat) : Bool :=
  id = 1 || id = 2

def stats_source_comparable (current reference : Nat) : Bool :=
  stats_source_measured current && (current = reference)

/-! ## Settlement retry state machine (`retryableJob` in autonomous-runtime)

Labels: 0 = terminal, 1 = retryable (same signature reconciled next cycle),
2 = prepared (ambiguous no-signature reconciliation, never re-quoted),
3 = retryable after a PROVEN blockhash expiry (finalized height past
lastValidBlockHeight and signature re-check still not_found — the dead
signature is cleared and the job re-quotes; never fires while unconfirmed or
expired). `prepared_no_sig` marks a prepared job without a broadcast
signature; `transient` is `isTransientSettlementError`; `expired` is the
max-pending window. Deterministic failures and every expired job terminalize;
a prepared no-signature job never becomes retryable. -/

def settlement_retry_state
    (prepared_no_sig transient expired blockhash_expired_confirmed : Bool) : Nat :=
  match prepared_no_sig, transient, expired, blockhash_expired_confirmed with
  | _, _, true, _ => 0
  | true, _, false, _ => 2
  | false, _, false, true => 3
  | false, true, false, false => 1
  | false, false, false, false => 0

/-! ## DLMM Pro paper-only scheduled-fee lane

Ported from `engine/venues/dlmm-pro-readonly.ts` (activation/circuit-breaker
access gate + linear scheduled-fee horizon average), `engine/pool-kind.ts`
(`feePctAt`/`expectedAverageFeePct` linear step), and
`engine/dlmm-pro-paper-service.ts` (paper-only admission + nowMs evaluation).
Fees are hundredths of a percent (10000 = 100%), times/periods are whole
Nat units (the host rounds to the kernel units before probing). The
activation boundary is inclusive (`now >= activation`) and unknown access or
a tripped/disabled breaker fails closed. -/

/-- Lane gate (`scheduleDlmmProPaperRefresh`, scan-universe.ts): the paper-only
DLMM Pro lane runs iff enabled AND paper trading is on. -/
def dlmm_pro_paper_runs (enabled paper : Bool) : Bool := enabled && paper

/-- Activation readiness: known activation time at or before `now`
(inclusive boundary, matching `nowMs >= activationTimeMs`). Unknown activation
or a pre-activation horizon fails closed. -/
def dlmm_pro_activation_ready
    (activation_known : Bool) (now activation : Nat) : Bool :=
  activation_known && decide (activation ≤ now)

/-- Circuit-breaker clearance: both states known AND breaker not tripped AND
actions not disabled. Any unknown/tripped/disabled state fails closed. -/
def dlmm_pro_breaker_clear
    (tripped_known tripped actions_known actions_disabled : Bool) : Bool :=
  tripped_known && !tripped && actions_known && !actions_disabled

/-- Fail-closed access gate (`hasOpenAccessState` + `poolEnterEligibility`):
active, eligible, activation-ready, and breaker-clear are all required. -/
def dlmm_pro_access_open
    (is_active activation_known eligible tripped_known tripped
      actions_known actions_disabled : Bool)
    (now activation : Nat) : Bool :=
  is_active && eligible &&
    dlmm_pro_activation_ready activation_known now activation &&
    dlmm_pro_breaker_clear tripped_known tripped actions_known actions_disabled

/-- Paper admission (`isDlmmProPaperCandidate`): basic pool fields + open
access + known/positive market fields at/above the TVL/APR/age floors. -/
def dlmm_pro_candidate_admitted
    (venue_ok price_ok tick_known schedule_known is_active eligible
      activation_known tripped_known tripped actions_known actions_disabled
      tvl_known volume_pos fee_known age_known : Bool)
    (now activation tvl fee_apr age tvl_floor fee_apr_floor age_floor : Nat) : Bool :=
  venue_ok && price_ok && tick_known && schedule_known &&
    dlmm_pro_access_open is_active activation_known eligible tripped_known
      tripped actions_known actions_disabled now activation &&
    tvl_known && volume_pos && fee_known && age_known &&
    decide (tvl_floor ≤ tvl) && decide (fee_apr_floor ≤ fee_apr) &&
    decide (age_floor ≤ age)

/-- Scheduled fee percent in the k-th period (`feePctAt`: linear decay
floored at `floor`, `cliff - decay * k` saturating at 0 then max floor). -/
def dlmm_pro_period_fee (cliff floor decay k : Nat) : Nat :=
  max floor (cliff - decay * k)

/-- Cumulative scheduled fee percent over the first `n` full periods. -/
def dlmm_pro_sum_fee (cliff floor decay : Nat) : Nat → Nat
  | 0 => 0
  | n + 1 =>
      dlmm_pro_period_fee cliff floor decay n +
        dlmm_pro_sum_fee cliff floor decay n

/-- Time-weighted average scheduled fee percent over `n` full periods
(`expectedAverageFeePct` linear schedule, integer division floors); a zero
horizon is the cliff fee. -/
def dlmm_pro_avg_fee (cliff floor decay : Nat) : Nat → Nat
  | 0 => cliff
  | n + 1 =>
      dlmm_pro_sum_fee cliff floor decay (n + 1) / (n + 1)

/-! ## Version policy (enter-only halt, issue #499)

Ported from `engine/version-policy.ts`: `versionPolicyBlocksAction` (action
codes: 1 = ENTER, 2 = EXIT, 3 = REBALANCE, 4 = HOLD, 5 = SETTLEMENT,
6 = CLAIM, 7 = RECONCILE, 8 = CLOSE) and `versionPolicyBlocksEnter`
(`evaluateVersionPolicy` state predicate). Only ENTER can ever be blocked;
every fail-open state (disabled, override, invalid, stale, unverified,
in-grace, version >= minSupported) returns false. -/

def versionPolicyBlocksAction (action : Nat) (blocks_enter : Bool) : Bool :=
  decide (action = 1) && blocks_enter

def versionPolicyBlocksEnter
    (enabled override valid fresh verified inGrace versionBelow : Bool) : Bool :=
  enabled && !override && valid && fresh && verified && !inGrace && versionBelow

/-! ## Jupiter Swap V2 route selection + fail-closed verifier gates

`resolveJupiterV2ModeRoute` in `engine/jupiter-v2-route.ts`: mode codes
0 = off, 1 = shadow, 2 = canary, 3 = live; action codes
0 = v1 (disabled/unavailable), 1 = fallback-v1, 2 = shadow (observe only),
3 = v2-live (execute V2). Unknown modes fail closed to v1. -/

def jupiter_v2_route_action (mode : Nat) (quote_available verified improves : Bool) : Nat :=
  match mode with
  | 0 => 0
  | 1 =>
      if quote_available then (if verified && improves then 2 else 1) else 0
  | 2 =>
      if quote_available then (if verified && improves then 3 else 1) else 0
  | 3 =>
      if quote_available then (if verified && improves then 3 else 1) else 0
  | _ => 0

/-- `requireSimulation` gate: incomplete/missing simulated deltas fail closed
when required; optional simulation metadata may be absent otherwise. -/
def jupiter_v2_sim_gate (require_sim complete : Bool) : Bool :=
  !require_sim || complete

/-- JupiterZ RFQ immutability gate: RFQ orders require the original `/order`
transaction bytes; other routers do not. -/
def jupiter_v2_rfq_gate (is_jupiterz has_original : Bool) : Bool :=
  !is_jupiterz || has_original

/-! ## Jupiter Swap V2 net output + fail-closed comparison/verifier gates

Ported from `engine/jupiter-v2-route.ts` (`computeJupiterV2NetOutputBreakdown`
/ `compareV2AgainstV1Route` / `resolveJupiterV2ModeRoute`) and
`engine/jupiter-v2-verify.ts` (`inspectComputeBudget`,
`assertRfqTransactionUnmodified`). Amounts are integer atomic units (Nat),
fees in basis points (0..10000), landing probability in millionths
(1_000_000 = 1.0), RFQ digests are Nat byte-contents hashes (equality models
byte-for-byte message equality). -/

/-- Platform fee in output atomic units: bps (clamped 0..10000) applied to
gross, floored, plus fixed extra fee. Matches `feeFromRate + extraFee` in
`computeJupiterV2NetOutputBreakdown` on exact integer inputs. -/
def jupiter_v2_fee_from_rate (gross fee_bps : Nat) : Nat :=
  (gross * ((min fee_bps 10000) * 100)) / 1_000_000

/-- Platform fee clamped to the gross output (never below zero net). -/
def jupiter_v2_platform_fee (gross fee_bps extra_fee : Nat) : Nat :=
  min gross (jupiter_v2_fee_from_rate gross fee_bps + extra_fee)

/-- Output remaining after the platform fee. -/
def jupiter_v2_after_fees (gross fee_bps extra_fee : Nat) : Nat :=
  gross - jupiter_v2_platform_fee gross fee_bps extra_fee

/-- Landing-probability adjusted output (`afterFees × micros / 1_000_000`),
with probability clamped to [0, 1_000_000]. -/
def jupiter_v2_landing_adjusted (gross fee_bps extra_fee landing_micros : Nat) : Nat :=
  (jupiter_v2_after_fees gross fee_bps extra_fee * min landing_micros 1_000_000) / 1_000_000

/-- Net expected V2 swap output in output atomic units after platform fee
(bps + extra fee), landing probability adjustment, and priority fee converted
to output units. Saturating subtraction clamps at 0, matching the TS
`computeJupiterV2NetOutputBreakdown(...).netOutAtomic` arithmetic. -/
def jupiter_v2_net_out
    (gross fee_bps extra_fee priority_out landing_micros : Nat) : Nat :=
  jupiter_v2_landing_adjusted gross fee_bps extra_fee landing_micros - priority_out

/-- V2-preferred comparison gate (`compareV2AgainstV1Route`): strictly better
net output with a positive v1 baseline (TS requires non-null deltaBps), and
either no minimum-improvement floor or the floor satisfied in bps
(cross-multiplied exact: `min_bps * v1 ≤ (v2 - v1) * 10000`). A tie or lower
net output never prefers V2. -/
def jupiter_v2_prefers_v2
    (v2_net v1_net min_improvement_bps : Nat) : Bool :=
  decide (0 < v1_net) && decide (v1_net < v2_net) &&
    (decide (min_improvement_bps = 0) ||
      decide (min_improvement_bps * v1_net ≤ (v2_net - v1_net) * 10000))

/-- Quote eligibility conjunction: local verification passed, fee known,
fresh/unexpired, and improves v1. -/
def jupiter_v2_quote_gate
    (verification_ok fee_known expiry_ok improves_v1 : Bool) : Bool :=
  verification_ok && fee_known && expiry_ok && improves_v1

/-- Route selection decision with fail-closed gates (codes match
`jupiter_v2_route_action`: 0 = v1, 1 = fallback-v1, 2 = shadow observe-only,
3 = v2-live). Mode codes: 0 off, 1 shadow, 2 canary, 3 live; unknown modes
fail closed to v1. Missing quote is normal v1; a present quote with unknown
fee, expired/invalid quote, failed local invariant verification, or no v1
improvement fails closed to fallback-v1 and never selects v2. -/
def jupiter_v2_route_select
    (mode : Nat) (quote_available verification_ok fee_known expiry_ok improves_v1 : Bool) : Nat :=
  if mode = 0 then 0
  else if mode = 1 then
    if quote_available then
      (if jupiter_v2_quote_gate verification_ok fee_known expiry_ok improves_v1 then 2 else 1)
    else 0
  else if mode = 2 then
    if quote_available then
      (if jupiter_v2_quote_gate verification_ok fee_known expiry_ok improves_v1 then 3 else 1)
    else 0
  else if mode = 3 then
    if quote_available then
      (if jupiter_v2_quote_gate verification_ok fee_known expiry_ok improves_v1 then 3 else 1)
    else 0
  else 0

/-- V1 message fee-cap check (`inspectComputeBudget` v1 branch): requires the
validated `transactionConfig` fee cap AND absence of any ComputeBudget program
instruction. The fail-closed instruction check prevents a hostile
SetComputeUnitPrice/SetComputeUnitLimit instruction from bypassing
`maxPriorityFeeLamports` (the M1 bypass caught in PR #539 review). -/
def jupiter_v2_v1_fee_cap_ok
    (config_fee_ok has_compute_budget_instruction : Bool) : Bool :=
  config_fee_ok && !has_compute_budget_instruction

/-- Legacy/v0 message fee-cap check: instruction-level validity (limit/price
formats, ranges, duplicate rejection, per-unit price cap) plus
`ceil(effectiveLimit × maxPrice / 1_000_000) ≤ max_fee_lamports`. -/
def jupiter_v2_legacy_fee_cap_ok
    (instructions_valid : Bool) (effective_limit max_price max_fee_lamports : Nat) : Bool :=
  instructions_valid &&
    decide ((effective_limit * max_price + 999_999) / 1_000_000 ≤ max_fee_lamports)

/-- Version-aware fee-cap gate: v1 uses the config + no-ComputeBudget gate;
legacy/v0 uses the compute-budget instruction cap. -/
def jupiter_v2_fee_cap_ok
    (is_v1 config_fee_ok has_compute_budget_instruction legacy_instructions_valid : Bool)
    (effective_limit max_price max_fee_lamports : Nat) : Bool :=
  match is_v1 with
  | true => jupiter_v2_v1_fee_cap_ok config_fee_ok has_compute_budget_instruction
  | false =>
      jupiter_v2_legacy_fee_cap_ok legacy_instructions_valid effective_limit max_price
        max_fee_lamports

/-- JupiterZ RFQ last-look immutability: candidate message digest must equal
the original `/order` transaction message digest exactly; any byte mutation
changes it and fails closed. -/
def jupiter_v2_rfq_bytes_immutable (original_digest candidate_digest : Nat) : Bool :=
  decide (original_digest = candidate_digest)

/-- RFQ submission gate: only `live` mode (code 3) may submit, and only a
signed, locally verified transaction whose RFQ message bytes are immutable
when the router requires immutability. Unknown/shadow/off modes, missing
signature, verification failure, and any byte mutation fail closed. -/
def jupiter_v2_rfq_submit_ok
    (mode_code : Nat) (requires_immutability signed verified : Bool)
    (original_digest candidate_digest : Nat) : Bool :=
  decide (mode_code = 3) && signed && verified &&
    (!requires_immutability ||
      jupiter_v2_rfq_bytes_immutable original_digest candidate_digest)

/-! ## Marketplace config packs and copy-signal v2 (issue #500, Wave 6B-3)

Ported from `engine/copy-signal-v2.ts` (`compileFollowerCopySignalV2` /
`compileVerifiedEnvelope`) and `engine/config-pack.ts`
(`validateProfileEntry`, `preparePackInstallToml`). -/

/-- v2 follower effective entry cap in cents. A valid signal's bounded weight
is basis points in `(0, 10000]` and scales the follower's local cap DOWN only
(floor(localCap × weight / 10000) ≤ localCap) — it is never a USD amount.
Invalid/unverified signals and out-of-range weights (0 or > 10000) fail closed
to 0. -/
def copy_signal_v2_effective_cap
    (valid_signal : Bool) (local_cap_c weight_bps : Nat) : Nat :=
  if valid_signal && decide (0 < weight_bps) && decide (weight_bps ≤ 10000)
  then (local_cap_c * weight_bps) / 10000
  else 0

/-- Follower action code: 0 = null (no hint — fail open to the local engine),
1 = ENTER, 2 = HOLD, 3 = REBALANCE, 4 = EXIT. Follower local EXIT is sovereign
(always wins over every creator action), an unverified/expired/replayed signal
fails open to null unless local EXIT, and a valid creator EXIT maps to EXIT. -/
def copy_signal_v2_follower_action
    (local_exit valid_signal : Bool) (creator_action : Nat) : Nat :=
  match local_exit with
  | true => 4
  | false =>
      match valid_signal, creator_action with
      | false, _ => 0
      | true, 1 => 1
      | true, 2 => 2
      | true, 3 => 3
      | true, 4 => 4
      | true, _ => 0

/-- Config pack install verdict pair: `(install_ok, installed_paper_trading)`.
A forbidden key, non-paper `AUTONOMOUS_TOKEN_MODE` (not off/shadow), or
`PAPER_TRADING=false` rejects the pack (`install_ok = false`). The installed
`PAPER_TRADING` component is ALWAYS `true` (the install layer forcibly writes
`PAPER_TRADING = true`, mirroring `preparePackInstallToml`). -/
def config_pack_install_ok
    (forbidden_key nonpaper_token_mode paper_trading_false : Bool) : Bool × Bool :=
  if forbidden_key || nonpaper_token_mode || paper_trading_false
  then (false, true)
  else (true, true)

/-- Blizz verdict codes (host-projected): 0 = unknown/unparseable, 1 =
`copy_small`, 2 = `copy_buys_set_stops`, 3 = `watch`, 4 = `do_not_copy`,
5 = `no_data`. Any other Nat is an unknown code and is treated exactly like
0 (fail-open). Only code 4 disqualifies. -/
def blizz_verdict_disqualifies (code : Nat) : Bool := decide (code = 4)

/-- Blizz boost inclusion (`blizzBoostIncluded` in
`engine/blizz-wallet-service.ts`): a wallet contributes to the bounded
copy-signal boost iff it is allowlisted AND its Blizz verdict — when known —
is not `do_not_copy`. Unknown codes never disqualify. -/
def blizz_boost_included (allowlisted : Bool) (code : Nat) : Bool :=
  allowlisted && !blizz_verdict_disqualifies code

/-! ## Runner dip-entry lifecycle + realized observation-window floors

Ported from `engine/runner-chase-relist.ts`
(`isProvablyUnfilledSingleSidedY` / `planChaseUpRange` /
`evaluateRunnerRelist`), `engine/range-stats.ts`
(`resolveRealizedTimeInRangeMinTrackedMs`) and
`engine/cycle/launch-helpers.ts` (`resolveNetBleedMinAgeMs`). -/

/-- Provably unfilled single-sided-Y dip entry
(`isProvablyUnfilledSingleSidedY`): entry legs are quote-only (X = 0, Y > 0),
no fees/rewards ever booked, the active bin sits strictly above the range
(`upper < active`), and — paper — the position was never observed in range,
or — live — on-chain holdings stay Y-only (X = 0, Y > 0: a fill converts Y→X).
Money amounts are cents (Nat), atomic holdings Nat, bins signed Int. -/
def provably_unfilled_single_sided_y
    (entry_x_c entry_y_c fees_c rewards_c : Nat)
    (active upper : Int)
    (paper_trading paper_never_in_range : Bool)
    (live_x live_y : Nat) : Bool :=
  decide (entry_x_c = 0) && decide (0 < entry_y_c) &&
    decide (fees_c = 0) && decide (rewards_c = 0) &&
    decide (upper < active) &&
    (if paper_trading then paper_never_in_range
     else decide (live_x = 0) && decide (0 < live_y))

/-- Chase-up target band (`planChaseUpRange`) over signed Int bins: a strictly
negative dip offset and positive half width, with the re-anchored upper edge
still strictly below the active bin (`newUpper < active`) and
`newLower < newUpper`. Returns none on any invalid / non-below-market input. -/
def plan_chase_up_band
    (active dip_offset half_width : Int) : Option (Int × Int) :=
  if decide (dip_offset < 0) && decide (1 ≤ half_width) then
    let new_upper := active + dip_offset + half_width
    let new_lower := active + dip_offset - half_width
    if decide (new_upper < active) && decide (new_lower < new_upper) then
      some (new_lower, new_upper)
    else none
  else none

/-- Post-fill runner relist verdict (`evaluateRunnerRelist`) in the 0/1/2
truth table: 0 = hold (blocked-live also projects to 0 = no relist), 1 = dump
(below range: drift still down), 2 = relist (above range, filled,
actionable). Unfilled hops hold first; below-range never relists; in-range
holds. -/
def runner_relist_action
    (filled actionable : Bool) (active lower upper : Int) : Nat :=
  if filled then
    (if decide (active < lower) then 1
     else if decide (upper < active) then
       (if actionable then 2 else 0)
     else 0)
  else 0

/-- Realized time-in-range observation-window floor
(`resolveRealizedTimeInRangeMinTrackedMs`): `max (5 * scan_interval_ms)
default_floor_ms`, optionally clamped DOWN by an explicit override (0 disables
the floor in tests); `min` never inflates above the base. -/
def realized_tir_min_tracked_ms
    (scan_interval_ms default_floor_ms : Nat) (has_override : Bool)
    (override_ms : Nat) : Nat :=
  let base := max (5 * scan_interval_ms) default_floor_ms
  if has_override then min base override_ms else base

/-- `[net-bleed]` minimum-age floor (`resolveNetBleedMinAgeMs`): the default
15m floor, optionally clamped DOWN by an explicit `MIN_YIELD_EXIT_AGE_MS`
override (including 0 in tests); never inflated above the default. -/
def net_bleed_min_age_ms
    (default_floor_ms : Nat) (has_override : Bool) (override_ms : Nat) : Nat :=
  if has_override then min default_floor_ms override_ms else default_floor_ms

/-- System One promotion per-cohort floor (`buildSystemOneReport`): each
stress cohort needs at least `max(10, ceil(minSamples/2))` closed samples —
a 30-sample total split 1-vs-29 can never promote. -/
def systemone_cohort_floor (min_samples : Nat) : Nat :=
  max 10 ((min_samples + 1) / 2)

/-- System One `readyForPromotion` conjunction over the caller-computed
boolean checks (avg-PnL lift > 0, high-cohort avg PnL > 0, win-rate delta
>= 0, profit-factor lift, calibration available, Brier beats the base
rate, single provider/model/contract): every check must hold AND both
cohorts must clear the floor AND the total must clear `min_samples`. -/
def systemone_promotion_ready
    (total high low min_samples : Nat)
    (avg_lift high_avg_pos win_rate_nonneg pf_lift calibration brier_beats single_provider : Bool) :
    Bool :=
  decide (min_samples ≤ total) &&
  decide (systemone_cohort_floor min_samples ≤ high) &&
  decide (systemone_cohort_floor min_samples ≤ low) &&
  avg_lift && high_avg_pos && win_rate_nonneg && pf_lift && calibration &&
  brier_beats && single_provider

/-! ## AX-Y: below-market entry-band margin contract

Ported from `engine/entry-range-guard.ts` (`MIN_ENTRY_EMPTY_BIN_MARGIN`,
`minDipOffsetBins`, `fitsBelowMarketBand`, and the `supported` budget that
`forcedYSupport`/`singleSidedYSupport` pass to it), plus the three dip-band
planners that clamp against it (`planTpRearm` in `engine/tp-rearm.ts`,
`limitProxyDip` in `engine/ta-signals.ts`, `resolveRunnerBandGeometry` in
`engine/cycle/entry-geometry.ts`).

The live-only break is PR #761: a band ending at `active - 1` is "wholly below
market" by the letter, but every bin in it shares an edge with the active bin,
so the guard has no active-bin slippage margin and refuses the entry — while a
single-sided-X deposit into a below-market band landed 0/0 tokens on-chain
(the 2026-12-15 zero-fill incident). Three planners now clamp to one shared
floor; these kernels are that floor and the guard's acceptance predicate. -/

/-- `MIN_ENTRY_EMPTY_BIN_MARGIN`: empty bins a below-market band keeps between
itself and the active bin. -/
def entry_empty_bin_margin : Int := 1

/-- `minDipOffsetBins(halfWidth) = -(halfWidth + 1 + margin)`: the least-deep
(closest to zero) dip offset the guard still accepts. -/
def min_dip_offset_bins (half_width : Nat) : Int :=
  -(Int.ofNat half_width) - 1 - entry_empty_bin_margin

/-- `fitsBelowMarketBand`: `-offset - floor(halfWidth) >= 1 + margin`. -/
def fits_below_market_band (dip_offset : Int) (half_width : Nat) : Bool :=
  decide (1 + entry_empty_bin_margin ≤ -dip_offset - Int.ofNat half_width)

/-- The guard's permitted active-bin slippage for a below-market band:
`active - upper - 1`, with `upper = active + dipOffset + halfWidth`. -/
def guard_below_market_bins (dip_offset : Int) (half_width : Nat) : Int :=
  -(dip_offset + Int.ofNat half_width) - 1

/-- The guard's `supported()` verdict: a range is compatible iff at least one
bin can accept the leg (`allowedBins >= 1`). -/
def guard_accepts_below_market_band (dip_offset : Int) (half_width : Nat) : Bool :=
  decide (1 ≤ guard_below_market_bins dip_offset half_width)

/-- The shared planner clamp: `Math.min(rawOffset, minDipOffsetBins(halfWidth))`
— the deeper (more negative) of the modeled drop and the guard floor. -/
def clamp_dip_offset_to_guard (raw_offset : Int) (half_width : Nat) : Int :=
  min raw_offset (min_dip_offset_bins half_width)

/-! ## P0-1: funded single-sided entry bounds + OOR-side classification

Ported from `engine/entry-range-guard.ts` (`resolveFundedBinBounds` /
`fundedBoundsForMode` and `classifyOorSide`). Bins ABOVE the active bin fund
token X and bins BELOW it fund token Y, so a single-sided deposit clamps the
planned band to the bins it can actually fill. A FORCED single-sided band that
overhangs the active bin clamps with `entry_empty_bin_margin` (1) empty bin of
margin — the same boundary `forcedYSupport` / `forcedXSupport` require — while
a band already strictly below/above the active bin stays untouched. Mode codes:
0 = two-sided, 1 = single-sided-Y, 2 = single-sided-X. -/

/-- Effective funded lower bound: single-sided-X (mode 2) starts at the active
bin (`max lower active`); a FORCED single-sided-X band that overhangs the
active bin (`lower ≤ active`) starts one empty-bin margin above it
(`active + 1 + margin`), matching `forcedXSupport`; bands already strictly
above the active bin stay untouched. Two-sided / single-sided-Y lower unchanged. -/
def funded_lower_bin (mode : Nat) (forced : Bool) (lower active : Int) : Int :=
  match mode with
  | 2 =>
      if forced then
        if decide (lower ≤ active) then active + 1 + entry_empty_bin_margin else lower
      else max lower active
  | _ => lower

/-- Effective funded upper bound: single-sided-Y (mode 1) stops at the active
bin (`min upper active`); a FORCED single-sided-Y band that overhangs the
active bin (`active ≤ upper`) stops one empty-bin margin below it
(`active - 1 - margin`), matching `forcedYSupport`; bands already strictly
below the active bin stay untouched. Two-sided / single-sided-X upper unchanged. -/
def funded_upper_bin (mode : Nat) (forced : Bool) (upper active : Int) : Int :=
  match mode with
  | 1 =>
      if forced then
        if decide (active ≤ upper) then active - 1 - entry_empty_bin_margin else upper
      else min upper active
  | _ => upper

/-- `resolveFundedBinBounds(...).ok`: the input range must be ordered
(`lower ≤ upper`) and the clamped bounds must still leave at least one funded
bin (`clampedLower ≤ clampedUpper`). Fails closed on an inverted range, a
single-sided band wholly on the unfunded side, or a forced band with no room
for the empty-bin margin. -/
def funded_bounds_valid
    (mode : Nat) (forced : Bool) (lower upper active : Int) : Bool :=
  decide (lower ≤ upper) &&
    decide (funded_lower_bin mode forced lower active ≤
      funded_upper_bin mode forced upper active)

/-- Which side of its range the active bin sits on (`classifyOorSide` in
`engine/entry-range-guard.ts`): 0 = in range (TS `null`), 1 = above
(`active > upper`), 2 = below (`active < lower`). The above check precedes
below, mirroring TS. -/
def classify_oor_side (lower upper active : Int) : Nat :=
  if decide (upper < active) then 1
  else if decide (active < lower) then 2
  else 0

/-! ## Settlement sale-impact probe budget + dust floor

Ported from `engine/autonomous/settlement-execution.ts`
(`SETTLEMENT_IMPACT_PROBE_DIVISORS`, `settlementProbeChunk`,
`isUsableProbeChunk`, `dyadicSaleProbe`). The full-size quote is followed by AT
MOST three dyadic prefix probes (½, ¼, ⅛); a within-cap probe settles at that
prefix, a breaching-but-quotable probe is remembered as the dust floor (the
smallest one, ⅛, wins because each step overwrites), and only a probe that
fails to quote at all is skipped. The ⅛ floor therefore always sells instead
of stranding the remainder, and the loop cannot emit more than three extra
quotes because the divisor list is a fixed 3-element constant. -/

/-- A probe outcome: `failed` = no quote at all, `breaching` = quotable but
over the impact cap, `withinCap` = quotable and inside the cap. -/
inductive ProbeOutcome where
  | failed
  | breaching
  | withinCap
  deriving DecidableEq

/-- `SETTLEMENT_IMPACT_PROBE_DIVISORS`: ½, ¼, ⅛ — three divisors, so at most
three extra quotes after the full-size attempt. -/
def settlement_probe_divisors : List Nat := [2, 4, 8]

/-- Extra-quote budget for one settlement sale resolution. -/
def settlement_probe_quote_budget : Nat := settlement_probe_divisors.length

/-- The probe chunks actually attempted for `amount`: a divisor is skipped when
its floor chunk is zero or no longer shrinks the sale (`isUsableProbeChunk`). -/
def settlement_probe_chunks (amount : Nat) : List Nat :=
  (settlement_probe_divisors.map (fun d => amount / d)).filter
    (fun c => decide (0 < c) && decide (c < amount))

/-- Which chunk a settlement sale submits: the first within-cap probe wins,
otherwise the last (smallest) breaching-but-quotable probe is the dust floor,
otherwise the carried floor, otherwise nothing. Mirrors `dyadicSaleProbe`. -/
def resolve_probe_aux : List (Nat × ProbeOutcome) → Option Nat → Option Nat
  | [], floor => floor
  | (chunk, outcome) :: rest, floor =>
      match outcome with
      | .withinCap => some chunk
      | .breaching => resolve_probe_aux rest (some chunk)
      | .failed => resolve_probe_aux rest floor

/-- Token-block metadata row read gate (`tokenBlockRowBlocksEnter` in
`engine/execution-helpers.ts`, consumed by `findBlockedToken` in
`engine/cycle/startup-and-hydration.ts`): a `token_block` / `token_rug_block`
row blocks ENTER iff the mint is NOT a base leg (SOL or an allowlisted
stablecoin) AND the row is present (`has_row`) with an unexpired expiry
(`now_ms < expires_ms`, strict `<`). `mint_is_base` is computed by the caller
as `mint === SOL_MINT || stablecoinMints.has(mint)`. -/
def token_block_row_blocks_enter
    (mint_is_base : Bool) (has_row : Bool) (now_ms expires_ms : Nat) : Bool :=
  !mint_is_base && has_row && decide (now_ms < expires_ms)

/-! ## Market-stage ENTER posture (Issue #574 Slice 3)

Ported from `engine/market-stage-policy.ts` (`resolveMarketStageEntryPolicy`).
Stage codes: 0 = unknown, 1 = growth, 2 = reversal, 3 = thin, 4 = crash.
Action codes: 0 = none (no opinion), 1 = throttle (thin: raise fee floor,
scale size down), 2 = block (crash: new ENTERs only). Policy disabled, unknown,
growth and reversal all return 0 (fail-open, no opinion). The fee-floor and
size multipliers are integer basis points (10000 = 1x): thin clamps the fee
floor multiplier to [1x, 10x] and the size multiplier to [0.05x, 1x]. -/

def market_stage_entry_action (enabled : Bool) (stage_code : Nat) : Nat :=
  if enabled then
    match stage_code with
    | 4 => 2
    | 3 => 1
    | _ => 0
  else 0

def market_stage_blocks_enter (enabled : Bool) (stage_code : Nat) : Bool :=
  market_stage_entry_action enabled stage_code == 2

def market_stage_fee_floor_mult_bps (enabled : Bool) (stage_code : Nat) (mult_bps : Nat) : Nat :=
  if market_stage_entry_action enabled stage_code = 1 then
    max 10000 (min 100000 mult_bps)
  else 10000

def market_stage_size_mult_bps (enabled : Bool) (stage_code : Nat) (mult_bps : Nat) : Nat :=
  if market_stage_entry_action enabled stage_code = 1 then
    max 500 (min 10000 mult_bps)
  else 10000

/-! ## Config unit kernels (Issue #888 Phase 2)

Volatility is normalized to price basis points (`stddev_bins × binStep`, with
binStep in bps/bin) and wall-clock durations derive effective cycle windows
against the effective scan cadence. Both are pure integer kernels shared by
the TS loader and the Blood port. -/

/-- Normalized volatility in milli-bps: stddev (milli-bins) × binStep. -/
def volatility_price_bps_milli (stddev_milli_bins bin_step_bps : Nat) : Nat :=
  stddev_milli_bins * bin_step_bps

/-- High-volatility gate: `stddevMilliBins × binStep >= thresholdBps × 1000`
(inclusive, matching the legacy `>=` boundary). -/
def is_high_volatility_price_bps
    (stddev_milli_bins bin_step_bps threshold_bps : Nat) : Bool :=
  decide (threshold_bps * 1000 ≤ stddev_milli_bins * bin_step_bps)

/-- Effective cycles for a wall-clock duration: 0ms disables (0 cycles); a
positive duration with an invalid zero cadence falls back to the 2-cycle
anti-phantom floor; otherwise `max 2 (ceil(duration / cycle))`. -/
def effective_cycles_for_duration (duration_ms cycle_ms : Nat) : Nat :=
  if duration_ms == 0 then 0
  else if cycle_ms == 0 then 2
  else max 2 (ceil_div duration_ms cycle_ms)

/-! ## Falling-knife hysteresis (W13 falling-knife family)

Ported from `engine/falling-knife.ts` (`evaluateFallingKnifeHysteresis`).
Price changes are signed integer basis points of the known ~24h change; drop
floor and hysteresis are non-negative basis points; timestamps are
milliseconds. The host resolves the TS defaults (drop floor 2500 bps,
hysteresis 500 bps, cooldown 1_800_000 ms) and projects
`changePct === null || !Number.isFinite` to `change_known = false`. Mode
codes: 0 = none, 1 = fresh trip (`trippedAtMs = nowMs`), 2 = active trip
(`trippedAtMs = lastTripAtMs`). -/

def falling_knife_recovery_floor_bps (drop_floor_bps hysteresis_bps : Nat) : Nat :=
  drop_floor_bps - hysteresis_bps

def falling_knife_fresh_trip
    (drift_known has_non_major change_known : Bool)
    (change_bps : Int) (drop_floor_bps : Nat) : Bool :=
  !drift_known && has_non_major && change_known &&
    decide (change_bps < -(drop_floor_bps : Int))

def falling_knife_active_window
    (has_last_trip : Bool) (last_trip_at_ms now_ms cooldown_ms : Nat) : Bool :=
  has_last_trip &&
    (decide (now_ms < last_trip_at_ms) || decide (now_ms - last_trip_at_ms < cooldown_ms))

def falling_knife_change_recovered
    (change_known : Bool) (change_bps : Int)
    (drop_floor_bps hysteresis_bps : Nat) : Bool :=
  change_known &&
    decide
      (change_bps >
        -((falling_knife_recovery_floor_bps drop_floor_bps hysteresis_bps : Nat) : Int))

def falling_knife_recovered
    (has_non_major : Bool) (has_last_trip : Bool)
    (last_trip_at_ms now_ms cooldown_ms : Nat)
    (change_known : Bool) (change_bps : Int)
    (drop_floor_bps hysteresis_bps : Nat) : Bool :=
  has_non_major &&
    falling_knife_active_window has_last_trip last_trip_at_ms now_ms cooldown_ms &&
    falling_knife_change_recovered change_known change_bps drop_floor_bps hysteresis_bps

def falling_knife_mode
    (has_non_major drift_known change_known : Bool)
    (change_bps : Int)
    (drop_floor_bps hysteresis_bps : Nat)
    (has_last_trip : Bool) (last_trip_at_ms now_ms cooldown_ms : Nat) : Nat :=
  if !has_non_major then 0
  else if falling_knife_active_window has_last_trip last_trip_at_ms now_ms cooldown_ms then
    if falling_knife_change_recovered change_known change_bps drop_floor_bps hysteresis_bps then
      0
    else 2
  else if falling_knife_fresh_trip drift_known has_non_major change_known change_bps
      drop_floor_bps then
    1
  else 0

def falling_knife_blocked
    (has_non_major drift_known change_known : Bool)
    (change_bps : Int)
    (drop_floor_bps hysteresis_bps : Nat)
    (has_last_trip : Bool) (last_trip_at_ms now_ms cooldown_ms : Nat) : Bool :=
  falling_knife_mode has_non_major drift_known change_known change_bps drop_floor_bps
    hysteresis_bps has_last_trip last_trip_at_ms now_ms cooldown_ms != 0

def falling_knife_tripped_at
    (has_non_major drift_known change_known : Bool)
    (change_bps : Int)
    (drop_floor_bps hysteresis_bps : Nat)
    (has_last_trip : Bool) (last_trip_at_ms now_ms cooldown_ms : Nat) : Option Nat :=
  match falling_knife_mode has_non_major drift_known change_known change_bps drop_floor_bps
    hysteresis_bps has_last_trip last_trip_at_ms now_ms cooldown_ms with
  | 1 => some now_ms
  | 2 => some last_trip_at_ms
  | _ => none

/-! ## Normal-lane below-spot BidAsk eligibility and bin bounds (W13
normal-bidask family)

Ported from `engine/normal-bidask-entry.ts`
(`resolveNormalBelowSpotBidAskPlan`). `bin_step_milli` is binStep × 1000,
`dip_offset_pct_micros` is dipOffsetPct × 1_000_000, `half_width_bins` is
floor(halfWidthBins), and `dip_offset_bins` is the host-projected
`max(1, |dipOffsetBinsForPct|)` (the float log/round step stays in the host).
`empty_margin_bins` is `MIN_ENTRY_EMPTY_BIN_MARGIN` (= 1); `is_major` projects
`!poolHasNonMajorLeg` (major-or-stable pairs are untouched). The resolved plan
is always `bidask` with a forced single-sided quote leg `y`; eligibility makes
the band non-empty and strictly below the active bin with the empty-bin
margin. -/

def normal_bidask_eligible
    (enabled is_major : Bool)
    (bin_step_milli dip_offset_pct_micros half_width_bins max_bins min_band_bins
      empty_margin_bins dip_offset_bins : Nat) : Bool :=
  enabled && !is_major &&
    decide (0 < bin_step_milli) && decide (0 < half_width_bins) &&
    decide (2 ≤ max_bins) && decide (1 ≤ min_band_bins) &&
    decide (dip_offset_pct_micros < 1_000_000) &&
    decide (1 ≤ empty_margin_bins) && decide (1 ≤ dip_offset_bins)

/-- Width floor: the configured depth floor, clamped to one position's cap. -/
def normal_bidask_band_floor (min_band_bins max_bins : Nat) : Nat :=
  min (max min_band_bins 1) (max_bins - 1)

/-- Full-span band: `2 × half-width + 1` minus the empty margin and dip, floored
    at `min_band_bins` and capped at `max_bins - 1` (one Meteora position). -/
def normal_bidask_band_bins
    (half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins : Nat) : Nat :=
  let max_band := max_bins - 1
  let target := (2 * half_width_bins + 1) - empty_margin_bins - dip_offset_bins
  min (max target (normal_bidask_band_floor min_band_bins max_bins)) max_band

def normal_bidask_upper_bin
    (active_bin_id : Int) (empty_margin_bins dip_offset_bins : Nat) : Int :=
  active_bin_id - (empty_margin_bins : Int) - (dip_offset_bins : Int)

def normal_bidask_lower_bin
    (active_bin_id : Int)
    (half_width_bins max_bins min_band_bins empty_margin_bins dip_offset_bins : Nat) : Int :=
  normal_bidask_upper_bin active_bin_id empty_margin_bins dip_offset_bins -
    (normal_bidask_band_bins half_width_bins max_bins min_band_bins empty_margin_bins
      dip_offset_bins : Int) + 1

/-! ## Filled-position time stop (normal-bidask filled-timebox family)

Ported from `engine/normal-bidask-lifecycle.ts` (`filledTimeboxExitFires`).
`age_ms` is the deterministic position age (now minus the entry timestamp) and
`max_hold_ms` is `NORMAL_BIDASK_FILLED_MAX_HOLD_HOURS` projected to integer
milliseconds. EXIT fires only when the stop is armed (`max_hold_ms > 0`), the
bid actually filled, it has NOT recovered into/above its entry band
(`recovered_since_fill = false`), and the age reached the limit. `0` is
completely inert, and the predicate is monotone in `age_ms`. -/

def filled_timebox_exit (age_ms max_hold_ms : Nat)
    (filled recovered_since_fill : Bool) : Bool :=
  decide (0 < max_hold_ms) && filled && !recovered_since_fill &&
    decide (max_hold_ms ≤ age_ms)

/-! ## TA-exhaustion relative profit floor (W13 ta-profit-floor family)

Ported from `engine/ta-exhaustion.ts` (`taExhaustionEffectiveMinNetUsd` /
`taExhaustionPnlGateSatisfied`). All money is integer cents and `min_net_bps`
is the relative floor in basis points (100 = 1%). The relative floor rounds to
the nearest cent using `round_div` (`(num + den / 2) / den`), matching the
`Math.round(usd * 100)` projection used by the parity harness; the effective
floor is `max(minNetUsdCents, relative floor)`. The gate reuses the
`ta_pnl_gate_min` signed-loss convention: unknown fails closed, a strictly
negative net fails closed, and a non-negative net must clear the effective
floor. -/

def ta_min_net_pct_cents (deployed_cents min_net_bps : Nat) : Nat :=
  round_div (deployed_cents * min_net_bps) 10_000

def ta_effective_min_net_cents
    (deployed_cents min_net_usd_cents min_net_bps : Nat) : Nat :=
  max min_net_usd_cents (ta_min_net_pct_cents deployed_cents min_net_bps)

def ta_pnl_gate_relative
    (known net_neg : Bool)
    (net_mag_cents deployed_cents min_net_usd_cents min_net_bps : Nat) : Bool :=
  known && !(net_neg && decide (0 < net_mag_cents)) &&
    decide (min_net_usd_cents ≤ net_mag_cents) &&
    decide (deployed_cents * min_net_bps ≤ net_mag_cents * 10_000)

/-! ## Downtrend + micro-cap entry guard (W14 downtrend-guard family)

Ported from `engine/downtrend-entry-guard.ts` (`downtrendGuardVerdictBps`,
`mcapFloorVerdictMicro`, `evaluateDowntrendAndMcapGuard`). Thresholds are
integer basis points (100% = 10_000 bps); the micro-cap floor compares
quantized micro-USD Ints. Verdict codes: 0 = allow, 1 = mcap floor,
2 = macro downtrend, 3 = dead-cat bounce. Unknown inputs fail open; major
legs/pairs are always exempt. -/

def downtrend_guard_allow : Nat := 0
def downtrend_guard_mcap_floor : Nat := 1
def downtrend_guard_macro_downtrend : Nat := 2
def downtrend_guard_dead_cat_bounce : Nat := 3

def macro_downtrend_drawdown_min_bps : Nat := 3500
def macro_downtrend_change24h_max_bps : Int := -1500
def dead_cat_change24h_max_bps : Int := -1000
def dead_cat_bounce_1h_min_bps : Nat := 1200

def downtrend_guard_verdict_bps
    (guard_enabled drawdown_known change24h_known change1h_known : Bool)
    (drawdown_bps change24h_bps change1h_bps : Int) : Nat :=
  if !guard_enabled then downtrend_guard_allow
  else if drawdown_known && change24h_known &&
      decide ((macro_downtrend_drawdown_min_bps : Int) ≤ drawdown_bps) &&
      decide (change24h_bps ≤ macro_downtrend_change24h_max_bps) then
    downtrend_guard_macro_downtrend
  else if change24h_known && change1h_known &&
      decide (change24h_bps ≤ dead_cat_change24h_max_bps) &&
      decide ((dead_cat_bounce_1h_min_bps : Int) ≤ change1h_bps) then
    downtrend_guard_dead_cat_bounce
  else downtrend_guard_allow

def mcap_floor_verdict_micro
    (token_known : Bool) (token_mcap_micro : Int)
    (floor_known : Bool) (min_mcap_micro : Int) : Nat :=
  if !token_known || !floor_known then 0
  else if min_mcap_micro ≤ 0 then 0
  else if token_mcap_micro ≤ 0 then 0
  else if token_mcap_micro < min_mcap_micro then 1
  else 0

def downtrend_and_mcap_guard_verdict
    (is_major guard_enabled : Bool)
    (token_known : Bool) (token_mcap_micro : Int)
    (floor_known : Bool) (min_mcap_micro : Int)
    (drawdown_known : Bool) (drawdown_bps : Int)
    (change24h_known : Bool) (change24h_bps : Int)
    (change1h_known : Bool) (change1h_bps : Int) : Nat :=
  if is_major then downtrend_guard_allow
  else if mcap_floor_verdict_micro token_known token_mcap_micro floor_known min_mcap_micro = 1 then
    downtrend_guard_mcap_floor
  else
    downtrend_guard_verdict_bps guard_enabled drawdown_known change24h_known change1h_known
      drawdown_bps change24h_bps change1h_bps

/-! ## Repeated-tremor bounce exit (W14 tremor-exit family)

Ported from `engine/tremor-exit.ts` (`evaluateTremorStep`). All price levels
are integer basis points (`pnlBps = round(pnlPct × 10_000)`) and timestamps
are integer milliseconds. `reason` codes: 0 = none, 1 = bounce, 2 = rebreak.
Invalid input or a disabled config (`minDrops = 0`) fails closed and returns
the prior state unchanged. The host normalizes the float config into
`drop_bps`, `severe_drop_bps`, `rearm_bps`, `bounce_exit_bps`, `rebreak_bps`
and `min_drops` before calling the kernel. -/

structure TremorState where
  timestamps : List Int
  inDip : Bool
  severeHitAt : Option Int
  hasRecoveredSinceArm : Bool
  deriving DecidableEq, Repr

structure TremorStepResult where
  exit : Bool
  reason : Nat
  tremorCount : Nat
  armed : Bool
  state : TremorState
  deriving DecidableEq, Repr

def tremor_prune
    (timestamps : List Int) (severe_hit : Option Int)
    (now_ms : Int) (window_ms : Nat) : List Int × Option Int :=
  (timestamps.filter (fun ts => decide (now_ms - ts ≤ (window_ms : Int))),
    match severe_hit with
    | none => none
    | some t => if decide (now_ms - t ≤ (window_ms : Int)) then some t else none)

def tremor_advance
    (pnl_bps now_ms : Int) (window_ms : Nat)
    (drop_bps severe_drop_bps rearm_bps : Int)
    (min_drops : Nat) (prior : TremorState) :
    TremorState × Nat × Bool × Bool :=
  let pruned := tremor_prune prior.timestamps prior.severeHitAt now_ms window_ms
  let timestamps0 := pruned.1
  let severe0 := pruned.2
  let severe := if decide (pnl_bps ≤ severe_drop_bps) then some now_ms else severe0
  let advanced :=
    if decide (rearm_bps ≤ pnl_bps) then (timestamps0, false)
    else if decide (pnl_bps ≤ drop_bps) && !prior.inDip then (timestamps0 ++ [now_ms], true)
    else (timestamps0, prior.inDip)
  let timestamps := advanced.1
  let in_dip := advanced.2
  let tremor_count := timestamps.length
  let severe_fresh :=
    match severe with
    | none => false
    | some t => decide (now_ms - t ≤ (window_ms : Int))
  let armed := decide (min_drops ≤ tremor_count) || severe_fresh
  let has_recovered :=
    if !armed then false
    else if decide (rearm_bps ≤ pnl_bps) then true
    else prior.hasRecoveredSinceArm
  ({ timestamps := timestamps, inDip := in_dip, severeHitAt := severe,
     hasRecoveredSinceArm := has_recovered }, tremor_count, severe_fresh, armed)

def tremor_exit_reason
    (armed : Bool) (pnl_bps : Int) (tremor_count min_drops : Nat)
    (has_recovered_since_arm : Bool)
    (drop_bps bounce_exit_bps rebreak_bps : Int) : Nat :=
  if !armed then 0
  else if decide (bounce_exit_bps ≤ pnl_bps) then 1
  else if (has_recovered_since_arm && decide (pnl_bps ≤ rebreak_bps)) ||
      (decide (min_drops + 1 ≤ tremor_count) && decide (pnl_bps ≤ drop_bps)) then 2
  else 0

def tremor_step
    (valid : Bool) (min_drops : Nat)
    (pnl_bps now_ms : Int) (window_ms : Nat)
    (drop_bps severe_drop_bps rearm_bps bounce_exit_bps rebreak_bps : Int)
    (prior : TremorState) : TremorStepResult :=
  if !valid || min_drops = 0 then
    { exit := false, reason := 0, tremorCount := prior.timestamps.length,
      armed := false, state := prior }
  else
    let advanced := tremor_advance pnl_bps now_ms window_ms drop_bps severe_drop_bps rearm_bps
      min_drops prior
    let state := advanced.1
    let tremor_count := advanced.2.1
    let armed := advanced.2.2.2
    let reason := tremor_exit_reason armed pnl_bps tremor_count min_drops
      state.hasRecoveredSinceArm drop_bps bounce_exit_bps rebreak_bps
    { exit := reason != 0, reason := reason, tremorCount := tremor_count,
      armed := armed, state := state }

/-! ## Maker-unwind normal-lane policy (W15 maker-unwind family)

Ported from `engine/maker-unwind.ts` (`evaluateMakerUnwind` and the
`makerUnwindGasCostBps` conservative ceiling). Basis points are integers
(10_000 = 100%), bin ids and timestamps are integers. The host projects USD
into micro-USD first — `usdToMicroUsdScaledFloor(positionSizeUsd, 1)` for the
position notional and `usdToMicroUsdScaledCeil(relistGasCostUsd, 1)` for the
relist gas — exactly the quantization the TS kernel itself performs, so the
compared numbers are the production numbers. Non-finite / non-integer inputs
(NaN, Infinity, fractional bin ids) cannot occur in this integer domain; the
TS path rejects them with `invalid-input` before the same comparisons.

Action codes: 0 = force-taker-exit, 1 = place-maker-unwind, 2 = hold.
Force reason codes: 0 = none, 1 = loss-cap, 2 = timeout, 3 = downtrend-break,
4 = quote-leg-x, 5 = no-token-x, 6 = not-oor-below, 7 = unprofitable-vs-gas,
8 = disabled, 9 = invalid-input. `oorCode`: 0 = below (the only side a maker
unwind may address), 1 = above, 2 = in range, 3 = unknown. -/

def maker_unwind_force : Nat := 0
def maker_unwind_place : Nat := 1
def maker_unwind_hold : Nat := 2

def maker_unwind_reason_none : Nat := 0
def maker_unwind_reason_loss_cap : Nat := 1
def maker_unwind_reason_timeout : Nat := 2
def maker_unwind_reason_downtrend_break : Nat := 3
def maker_unwind_reason_quote_leg_x : Nat := 4
def maker_unwind_reason_no_token_x : Nat := 5
def maker_unwind_reason_not_oor_below : Nat := 6
def maker_unwind_reason_unprofitable_vs_gas : Nat := 7
def maker_unwind_reason_disabled : Nat := 8
def maker_unwind_reason_invalid_input : Nat := 9

structure MakerUnwindConfig where
  enabled : Bool
  widthBins : Nat
  minOffsetBins : Nat
  maxTimeoutMs : Nat
  maxLossBps : Int
  minExpectedSaveBps : Int
  maxDowntrendBps : Int
  deriving DecidableEq, Repr

structure MakerUnwindInput where
  oorCode : Nat
  activeBinId : Int
  binStep : Nat
  hasTokenX : Bool
  isQuoteStableOrSolX : Bool
  positionSizeMicro : Nat
  unrealizedPnlBps : Int
  recentDriftBps : Int
  estimatedTakerImpactBps : Int
  baseFeeRateBps : Int
  relistGasCostMicro : Nat
  unwindStartedAtMs : Option Int
  nowMs : Int
  lossCapBreached : Bool
  deriving DecidableEq, Repr

structure MakerUnwindVerdict where
  action : Nat
  reason : Nat
  lowerBinId : Int
  upperBinId : Int
  expectedEdgeBps : Int
  timeoutAtMs : Int
  remainingMs : Int
  deriving DecidableEq, Repr

def maker_unwind_force_verdict (reason : Nat) : MakerUnwindVerdict :=
  { action := maker_unwind_force, reason := reason, lowerBinId := 0, upperBinId := 0,
    expectedEdgeBps := 0, timeoutAtMs := 0, remainingMs := 0 }

/-- Conservative relist gas in bps of the position notional, rounded UP: the
ceiling of `gasMicro * 10_000 / sizeMicro`; a non-positive notional is unknown
(`none`), a zero gas cost is exactly 0 bps. -/
def maker_unwind_gas_bps (position_size_micro relist_gas_micro : Nat) : Option Nat :=
  if position_size_micro = 0 then none
  else if relist_gas_micro = 0 then some 0
  else some ((relist_gas_micro * 10_000 + position_size_micro - 1) / position_size_micro)

/-- Malformed config (width/offset/timeout below 1, negative min-save) fails
closed. `minExpectedSaveBps` is signed so a negative floor is representable and
rejected, matching the TS `isIntegerAtLeast(..., 0)` check. -/
def maker_unwind_config_valid (c : MakerUnwindConfig) : Bool :=
  decide (1 ≤ c.widthBins) && decide (1 ≤ c.minOffsetBins) &&
    decide (1 ≤ c.maxTimeoutMs) && decide (0 ≤ c.minExpectedSaveBps)

def maker_unwind_input_valid (i : MakerUnwindInput) : Bool :=
  decide (i.oorCode ≤ 3) && decide (1 ≤ i.binStep) &&
    decide (1 ≤ i.positionSizeMicro) &&
    match i.unwindStartedAtMs with
    | none => true
    | some started => decide (started ≤ i.nowMs)

/-- EXIT sovereignty: an explicit loss-cap flag or PnL at/below the hard floor. -/
def maker_unwind_loss_cap_triggered (i : MakerUnwindInput) (c : MakerUnwindConfig) : Bool :=
  i.lossCapBreached || decide (i.unrealizedPnlBps ≤ c.maxLossBps)

def maker_unwind_elapsed_ms (i : MakerUnwindInput) : Option Int :=
  match i.unwindStartedAtMs with
  | none => none
  | some started => some (i.nowMs - started)

/-- Safety checks that do not need the clock. A disabled policy reports
`disabled` even when a window is somehow active (the timeout check runs first). -/
def maker_unwind_safety_rest (i : MakerUnwindInput) (c : MakerUnwindConfig) : Option Nat :=
  if !c.enabled then some maker_unwind_reason_disabled
  else if i.isQuoteStableOrSolX then some maker_unwind_reason_quote_leg_x
  else if !i.hasTokenX then some maker_unwind_reason_no_token_x
  else if decide (i.recentDriftBps ≤ c.maxDowntrendBps) then
    some maker_unwind_reason_downtrend_break
  else none

/-- Timeout supremacy: an elapsed window at/over the cap forces the taker exit
before any other safety reason is consulted. -/
def maker_unwind_safety_reason
    (i : MakerUnwindInput) (c : MakerUnwindConfig) (elapsed : Option Int) : Option Nat :=
  match elapsed with
  | none => maker_unwind_safety_rest i c
  | some e =>
    if decide ((c.maxTimeoutMs : Int) ≤ e) then some maker_unwind_reason_timeout
    else maker_unwind_safety_rest i c

/-- Placement: strictly-above-active Ask geometry, non-negative net edge above
the configured floor, and conservative gas accounting. Every failing check
reports its own force reason in the same order the TS kernel checks them. -/
def maker_unwind_placement (i : MakerUnwindInput) (c : MakerUnwindConfig) : MakerUnwindVerdict :=
  if i.oorCode ≠ 0 then maker_unwind_force_verdict maker_unwind_reason_not_oor_below
  else
    match maker_unwind_gas_bps i.positionSizeMicro i.relistGasCostMicro with
    | none => maker_unwind_force_verdict maker_unwind_reason_invalid_input
    | some gasCostBps =>
      let edge : Int := i.estimatedTakerImpactBps + i.baseFeeRateBps - (gasCostBps : Int)
      if decide (edge < 0) || decide (edge < c.minExpectedSaveBps) then
        maker_unwind_force_verdict maker_unwind_reason_unprofitable_vs_gas
      else
        let lower : Int := i.activeBinId + (c.minOffsetBins : Int)
        let upper : Int := lower + (c.widthBins : Int) - 1
        let timeoutAt : Int := i.nowMs + (c.maxTimeoutMs : Int)
        if decide (lower ≤ i.activeBinId) then
          maker_unwind_force_verdict maker_unwind_reason_invalid_input
        else if decide (upper < lower) then
          maker_unwind_force_verdict maker_unwind_reason_invalid_input
        else
          { action := maker_unwind_place, reason := maker_unwind_reason_none,
            lowerBinId := lower, upperBinId := upper, expectedEdgeBps := edge,
            timeoutAtMs := timeoutAt, remainingMs := 0 }

/-- The maker-unwind decision kernel: loss cap, then config/input validity,
then timeout/safety, then hold-or-place. -/
def evaluate_maker_unwind
    (i : MakerUnwindInput) (c : MakerUnwindConfig) : MakerUnwindVerdict :=
  if maker_unwind_loss_cap_triggered i c then
    maker_unwind_force_verdict maker_unwind_reason_loss_cap
  else if !maker_unwind_config_valid c then
    maker_unwind_force_verdict maker_unwind_reason_invalid_input
  else if !maker_unwind_input_valid i then
    maker_unwind_force_verdict maker_unwind_reason_invalid_input
  else
    match maker_unwind_safety_reason i c (maker_unwind_elapsed_ms i) with
    | some reason => maker_unwind_force_verdict reason
    | none =>
      match maker_unwind_elapsed_ms i with
      | some e =>
        { action := maker_unwind_hold, reason := maker_unwind_reason_none,
          lowerBinId := 0, upperBinId := 0, expectedEdgeBps := 0, timeoutAtMs := 0,
          remainingMs := (c.maxTimeoutMs : Int) - e }
      | none => maker_unwind_placement i c

/-! ## Companion chat command guard (W16 companion-guard family)

Ported from `engine/companion-guard.ts` (`evaluateCompanionCommandGuard`).
Chat is untrusted input: a companion bot authorizes every command here BEFORE
it reads, proposes, writes config or starts a confirmation flow. The command
and verdict codes are a frozen integer contract shared with the Blood port
(`native/blood/companion_guard_kernels.blood`) and the TypeScript oracle.

Command codes: 1 open, 2 scan, 3 status, 4 pnl, 5 audit, 6 config-show,
7 proposals, 8 issue (reads); 9 propose, 10 approve, 11 reject, 12 close,
13 pause, 14 resume, 15 config-set (mutations). Verdict codes: 0 allowed-read,
1 allowed-mutation, 2 confirmation-required, 3 unallowlisted-chat,
4 mutations-disabled, 5 sensitive-key-blocked, 6 confirmation-expired,
7 unknown-command. -/

def companion_guard_allowed_read : Nat := 0
def companion_guard_allowed_mutation : Nat := 1
def companion_guard_confirmation_required : Nat := 2
def companion_guard_unallowlisted_chat : Nat := 3
def companion_guard_mutations_disabled : Nat := 4
def companion_guard_sensitive_key_blocked : Nat := 5
def companion_guard_confirmation_expired : Nat := 6
def companion_guard_unknown_command : Nat := 7

def companion_is_read_command (code : Nat) : Bool :=
  decide (1 ≤ code ∧ code ≤ 8)

def companion_is_mutation_command (code : Nat) : Bool :=
  decide (9 ≤ code ∧ code ≤ 15)

def companion_is_approval_command (code : Nat) : Bool :=
  code = 10 || code = 11 || code = 12

def companion_is_config_set (code : Nat) : Bool :=
  code = 15

/-- A non-positive TTL or a passed deadline means the confirmation can no
longer be proven fresh; expiry is a hard deny, never a prompt loop. -/
def companion_confirmation_expired (now_ms expires_at_ms ttl_ms : Int) : Bool :=
  decide (ttl_ms ≤ 0) || decide (now_ms > expires_at_ms)

/-- The companion command guard (TS `evaluateCompanionCommandGuard`): chat
allowlist, then the command class, then the mutation opt-in, then the sensitive
key block, then approval expiry/confirmation. -/
def companion_cmd_guard
    (chat_allowlisted : Bool) (command_code : Nat) (mutations_enabled : Bool)
    (sensitive_key : Bool) (confirmed : Bool)
    (now_ms expires_at_ms ttl_ms : Int) : Nat :=
  if !chat_allowlisted then
    companion_guard_unallowlisted_chat
  else if companion_is_read_command command_code then
    companion_guard_allowed_read
  else if companion_is_mutation_command command_code then
    if !mutations_enabled then
      companion_guard_mutations_disabled
    else if companion_is_config_set command_code && sensitive_key then
      companion_guard_sensitive_key_blocked
    else if companion_is_approval_command command_code then
      if companion_confirmation_expired now_ms expires_at_ms ttl_ms then
        companion_guard_confirmation_expired
      else if !confirmed then
        companion_guard_confirmation_required
      else
        companion_guard_allowed_mutation
    else
      companion_guard_allowed_mutation
  else
    companion_guard_unknown_command

/-- Robinhood Chain id guard: only mainnet (4663) and testnet (46630) are
accepted; any other id fails closed. Mirrors Blood `chain_id_ok`. -/
def robinhood_chain_id_ok (chain_id : Nat) : Bool :=
  chain_id = 4663 || chain_id = 46630

/-- Robinhood descriptor guard: the network code selects the expected EIP-155
chain id, ETH stays 18 decimals and stock tokens stay 18-decimal ERC-20s.
Unknown network codes fail closed. Mirrors Blood `descriptor_ok`. -/
def robinhood_descriptor_ok
    (network_code eip155_chain_id native_decimals stock_token_decimals : Nat) : Bool :=
  (network_code = 0 || network_code = 1) &&
    eip155_chain_id = (if network_code = 0 then 4663 else 46630) &&
    native_decimals = 18 &&
    stock_token_decimals = 18

/-- Token transfer-restriction screen over host-decoded flags: fail closed on
unknown or restricted tokens; a required allowlist must explicitly list the
token. Mirrors Blood `transfer_restriction_allows`. -/
def robinhood_transfer_restriction_allows
    (known paused frozen blacklisted whitelist_required whitelisted
      transfer_agent_blocked jurisdiction_blocked : Bool) : Bool :=
  known && !paused && !frozen && !blacklisted && !transfer_agent_blocked &&
    !jurisdiction_blocked && (!whitelist_required || whitelisted)

/-! ## Small decision predicates (small-predicates family) -/

/-- Hard position-age backstop: enabled positive max age, non-launch, age at or
over the limit. Mirrors Blood `max_position_age_breached`. -/
def max_position_age_breached (is_launch : Bool) (age_ms max_age_ms : Nat) : Bool :=
  !is_launch && decide (0 < max_age_ms) && decide (max_age_ms ≤ age_ms)

/-- Fee starvation: at/over the age floor AND combined fees + rewards below the
shortfall floor (micro-USD). Mirrors Blood `fee_starved`. -/
def fee_starved
    (age_ms fees_micro rewards_micro starve_age_ms starve_fees_micro : Nat) : Bool :=
  decide (0 < starve_age_ms) && decide (starve_age_ms ≤ age_ms) &&
    decide (fees_micro + rewards_micro < starve_fees_micro)

/-- Single-sided-Y position strictly above its upper bin (chase-withhold shape).
Mirrors Blood `single_sided_oor_above_shape`. -/
def single_sided_oor_above_shape
    (enabled is_single_sided_y : Bool) (active_bin upper_bin : Int) : Bool :=
  enabled && is_single_sided_y && decide (upper_bin < active_bin)

/-- Single-sided OOR-above profit lock: the shape plus a known matured OOR stint
with the 5-minute grace floor. Mirrors Blood `single_sided_oor_above_exit`. -/
def single_sided_oor_above_exit
    (enabled is_single_sided_y oor_since_known : Bool)
    (active_bin upper_bin : Int)
    (oor_since_ms now_ms configured_grace_ms : Nat) : Bool :=
  single_sided_oor_above_shape enabled is_single_sided_y active_bin upper_bin &&
    oor_since_known && decide (oor_since_ms ≤ now_ms) &&
    decide (max 300000 configured_grace_ms ≤ now_ms - oor_since_ms)

/-- Open position count for one token id over paired open-position legs. -/
def count_open_for (id : Nat) (open_x open_y : List Nat) : Nat :=
  ((open_x.zip open_y).filter fun pair => pair.1 == id || pair.2 == id).length

/-- Candidate ids deduped in first-appearance order, ignoring the 0 sentinel. -/
def dedupe_candidate_ids (ids : List Nat) : List Nat :=
  ids.foldl
    (fun acc id =>
      if id == 0 || acc.contains id then acc else acc ++ [id])
    []

/-- First capped candidate id (0 = none). Mirrors Blood
`per_token_cap_blocked_id`. -/
def per_token_cap_blocked_id
    (cap : Nat) (candidate_ids open_x open_y : List Nat) : Nat :=
  let rec firstBlocking (ids : List Nat) : Nat :=
    match ids with
    | [] => 0
    | id :: rest =>
        if cap ≤ count_open_for id open_x open_y then id else firstBlocking rest
  if cap == 0 then 0 else firstBlocking (dedupe_candidate_ids candidate_ids)

/-- Per-token cap allows when no candidate id is blocked. Mirrors Blood
`per_token_cap_allows`. -/
def per_token_cap_allows
    (cap : Nat) (candidate_ids open_x open_y : List Nat) : Bool :=
  per_token_cap_blocked_id cap candidate_ids open_x open_y == 0

/-- UTC session window containment: hour of day inside clamped `[start, end)`;
equal endpoints are empty, end 24 runs to midnight, start > end wraps.
Mirrors Blood `utc_session_window_contains`. -/
def utc_session_window_contains (now_ms start_hour end_hour : Nat) : Bool :=
  let win_start := min start_hour 23
  let win_end := min end_hour 24
  if win_start == win_end then false
  else
    let hour := (now_ms % 86400000) / 3600000
    if win_end == 24 then decide (win_start ≤ hour)
    else if win_start < win_end then decide (win_start ≤ hour) && decide (hour < win_end)
    else decide (win_start ≤ hour) || decide (hour < win_end)

structure ConsecObservation where
  known : Bool
  is_loss : Bool
  loss_micro : Nat
  deposited_micro : Nat
  closed_at_ms : Nat

/-- Loss materiality: both floors zero counts every negative; otherwise the
absolute micro-USD floor OR the deposited ppm percentage floor. Mirrors Blood
`loss_is_material`. -/
def consec_loss_material
    (o : ConsecObservation) (min_loss_micro min_loss_pct_ppm : Nat) : Bool :=
  if min_loss_micro == 0 && min_loss_pct_ppm == 0 then true
  else if 0 < min_loss_micro && min_loss_micro ≤ o.loss_micro then true
  else if 0 < min_loss_pct_ppm && 0 < o.deposited_micro then
    decide (o.deposited_micro * min_loss_pct_ppm ≤ o.loss_micro * 1000000)
  else false

/-- Newest-first priced material losing streak: unknown skipped, priced
non-loss breaks, immaterial scratch skipped. Mirrors Blood
`consec_loss_streak`. -/
def consec_loss_streak
    (min_loss_micro min_loss_pct_ppm : Nat) : List ConsecObservation → Nat
  | [] => 0
  | o :: rest =>
      if !o.known then consec_loss_streak min_loss_micro min_loss_pct_ppm rest
      else if !o.is_loss then 0
      else if consec_loss_material o min_loss_micro min_loss_pct_ppm then
        1 + consec_loss_streak min_loss_micro min_loss_pct_ppm rest
      else consec_loss_streak min_loss_micro min_loss_pct_ppm rest

/-- Consecutive-loss trip: max 0 disables; trips at/over the max. Mirrors Blood
`consec_loss_trip`. -/
def consec_loss_trip
    (max_losses min_loss_micro min_loss_pct_ppm : Nat)
    (observations : List ConsecObservation) : Bool :=
  decide (0 < max_losses) &&
    decide (max_losses ≤ consec_loss_streak min_loss_micro min_loss_pct_ppm observations)

/-- Asymmetric payoff gate: active ratio/cap/ticket, blocked when the expected
net cannot cover `ratio × positionSize × min(cap, 1)`. Mirrors Blood
`risk_reward_blocked`. -/
def risk_reward_blocked
    (expected_net_micro : Int)
    (position_size_micro loss_cap_ppm min_ratio_ppm : Nat) : Bool :=
  if min_ratio_ppm == 0 || loss_cap_ppm == 0 || position_size_micro == 0 then false
  else
    decide (expected_net_micro * (1000000000000 : Int) <
      Int.ofNat (position_size_micro * min loss_cap_ppm 1000000 * min_ratio_ppm))

/-- Stop risk in micro-USD for an ACTIVE payoff gate (0 when inactive). Mirrors
Blood `risk_reward_stop_risk_micro`. -/
def risk_reward_stop_risk_micro
    (position_size_micro loss_cap_ppm min_ratio_ppm : Nat) : Nat :=
  if min_ratio_ppm == 0 || loss_cap_ppm == 0 || position_size_micro == 0 then 0
  else (position_size_micro * min loss_cap_ppm 1000000) / 1000000

/-- Required expected net in micro-USD for an ACTIVE payoff gate. Mirrors Blood
`risk_reward_required_net_micro`. -/
def risk_reward_required_net_micro
    (position_size_micro loss_cap_ppm min_ratio_ppm : Nat) : Nat :=
  let stop := risk_reward_stop_risk_micro position_size_micro loss_cap_ppm min_ratio_ppm
  if stop == 0 then 0 else (stop * min_ratio_ppm) / 1000000

/-- Extreme-crash bypass: mark loss at/over 1.5× the effective cap (clamped to
a full loss), with the 1 ppb tolerance. Mirrors Blood `severe_loss_cap_breach`. -/
def severe_loss_cap_breach (loss_ppb : Int) (max_loss_ppb : Nat) : Bool :=
  if max_loss_ppb == 0 then false
  else
    let cap := min max_loss_ppb 1000000000
    let threshold2 := min (cap * 3) 2000000000
    decide (Int.ofNat threshold2 ≤ loss_ppb * 2 + 2)

structure LossCapConfirmation where
  fire : Bool
  streak : Nat
  pending : Bool
  next_known : Bool
  next_last_counted_ms : Int

/-- Fresh-observation loss-cap confirmation step. Mirrors Blood
`confirm_loss_cap`. -/
def confirm_loss_cap
    (breached severe_breach : Bool) (required_polls prior_streak : Nat)
    (prior_known : Bool)
    (prior_last_counted_ms now_ms min_interval_ms : Int) : LossCapConfirmation :=
  if !breached && !severe_breach then
    ⟨false, 0, false, false, 0⟩
  else
    let required := if required_polls == 0 then 1 else required_polls
    let fresh :=
      if !prior_known then true
      else if now_ms < prior_last_counted_ms then false
      else decide (min_interval_ms ≤ now_ms - prior_last_counted_ms)
    let prior_count := if prior_known then prior_streak else 0
    let streak :=
      if fresh then min required (prior_count + 1)
      else max 1 prior_count
    let next_last :=
      if fresh then now_ms
      else if prior_known then prior_last_counted_ms
      else now_ms
    let fire := severe_breach || required ≤ 1 || required ≤ streak
    ⟨fire, streak, !fire, true, next_last⟩

/-- Watchdog mark-cache bypass: pending confirmation, out-of-range, or a mark
loss at/over half the effective cap (1 ppb tolerance). Mirrors Blood
`watchdog_cache_bypass`. -/
def watchdog_cache_bypass
    (pending_streak : Nat) (oor loss_known : Bool)
    (loss_ppb : Int) (cap_ppb : Nat) : Bool :=
  if pending_streak > 0 || oor then true
  else if cap_ppb == 0 || !loss_known then false
  else decide (Int.ofNat cap_ppb ≤ loss_ppb * 2 + 2)

/-- Effective base execution impact cap: configured bounded by the hard max.
Mirrors Blood `quote_impact_base_cap_bps`. -/
def quote_impact_base_cap_bps (configured_bps hard_max_bps : Nat) : Nat :=
  min configured_bps hard_max_bps

/-- Effective impact cap: base cap, or the bounded exit-settlement ceiling
(0 = off). Mirrors Blood `quote_impact_cap_bps`. -/
def quote_impact_cap_bps
    (configured_bps hard_max_bps exit_settlement_max_bps exit_hard_max_bps : Nat) : Nat :=
  let base := quote_impact_base_cap_bps configured_bps hard_max_bps
  if exit_settlement_max_bps == 0 then base
  else max base (min exit_settlement_max_bps exit_hard_max_bps)

/-- Quote impact refusal is strictly above the effective cap. Mirrors Blood
`quote_impact_exceeds`. -/
def quote_impact_exceeds (price_impact_bps cap_bps : Nat) : Bool :=
  decide (cap_bps < price_impact_bps)

/-! ## Route intermediate spend authorization (cumulative)

`engine/swap-tx-verify.ts` bounds a wallet transfer of a quote-declared route
intermediate mint by BOTH the hop amount and the cumulative amount already
spent for that mint. The host projects a missing quote budget to 0, so the
`0 < budget` term IS the fail-closed missing-budget rule. -/

/-- A positive quoted budget authorizes an intermediate hop only when the
cumulative spend after the hop stays within it; a zero budget always rejects.
The TS twin is `intermediateSpendAllowed` in `engine/swap-token-policy.ts`. -/
def intermediate_spend_allowed (budget spent amount : Nat) : Bool :=
  decide (0 < budget) && decide (spent + amount ≤ budget)

/-! ## Scoring / calibration / models golden integer kernels

`engine/lp-score.ts` neutral-band classification, weighted centi score,
cohort-bias coverage guard, evidence level and profit-source share; the
`engine/systemone-calibration.ts` observed-event label threshold predicates;
and the `engine/promotion-readiness.ts` metric threshold checks. Blood twin:
`native/blood/scoring_kernels.blood` (`scoring` family).

Amounts are integers (LP pico-USD, labels/promotion nano-USD); every decision
is an exact cross-multiply with no division except the centi score's single
half-up rounding. -/

/-- LP neutral-band classification: 0 win, 1 neutral, 2 loss. The neutral band
is `deposits_pico / 10000`; `pnl_pico * 10000 > deposits_pico` crosses above it. -/
def lp_win_class (pnl_negative : Bool) (pnl_pico deposits_pico : Nat) : Nat :=
  let over := deposits_pico < pnl_pico * 10000
  if pnl_negative then (if over then 2 else 1)
  else (if over then 0 else 1)

/-- Weighted five-dimension score in centi (weights 30/20/20/15/15, half-up). -/
def lp_weighted_centi
    (profit_centi capital_centi fee_centi consistency_centi loss_centi : Nat) : Nat :=
  (30 * profit_centi + 20 * capital_centi + 20 * fee_centi
    + 15 * consistency_centi + 15 * loss_centi + 50) / 100

/-- Cohort-bias guard: untrustworthy share ≤ 25% over a non-empty cohort. -/
def lp_coverage_complete (scored incomplete rent_unaccounted : Nat) : Bool :=
  let untrustworthy := incomplete + rent_unaccounted
  let denominator := scored + untrustworthy
  decide (0 < denominator) && decide (4 * untrustworthy ≤ denominator)

/-- Evidence level: 2 full (weeks ≥ 4, scored ≥ 10, complete), 1 developing
(weeks ≥ 2, scored ≥ 4), 0 limited. -/
def lp_evidence_level (active_weeks scored : Nat) (coverage_complete : Bool) : Nat :=
  if coverage_complete && 4 ≤ active_weeks && 10 ≤ scored then 2
  else if 2 ≤ active_weeks && 4 ≤ scored then 1
  else 0

/-- Profit-source code: 0 fees, 1 rewards, 2 liquidity, 3 mixed, 4 no_profit.
Ties keep the earlier source (fees first); a top share below 60% is mixed. -/
def lp_profit_source
    (net_positive : Bool) (fees_nano rewards_nano liquidity_nano : Nat) : Nat :=
  if !net_positive then 4
  else
    let total := fees_nano + rewards_nano + liquidity_nano
    if total == 0 then 3
    else
      let top1 := max fees_nano rewards_nano
      let top := max top1 liquidity_nano
      let index :=
        if liquidity_nano > top1 then 2
        else if rewards_nano > fees_nano then 1
        else 0
      if total * 6 ≤ top * 10 then index else 3

def promotion_live_days_pass
    (live_span_known : Bool) (live_span_ms min_live_ms : Nat) : Bool :=
  live_span_known && decide (min_live_ms ≤ live_span_ms)

def promotion_priced_closes_pass (priced_closes min_priced_closes : Nat) : Bool :=
  decide (min_priced_closes ≤ priced_closes)

def promotion_profit_factor_pass
    (priced_closes gross_wins_nano gross_losses_nano min_profit_factor_ppm : Nat)
    (profit_factor_unbounded : Bool) : Bool :=
  if priced_closes == 0 then false
  else if profit_factor_unbounded then true
  else if gross_losses_nano == 0 then false
  else decide (min_profit_factor_ppm * gross_losses_nano ≤ gross_wins_nano * 1000000)

def promotion_mean_net_pnl_pass
    (priced_closes : Nat) (net_negative : Bool) (net_abs_nano min_mean_net_nano : Nat) : Bool :=
  if priced_closes == 0 || net_negative then false
  else decide (min_mean_net_nano * priced_closes < net_abs_nano)

def promotion_max_drawdown_pass
    (drawdown_known : Bool) (max_drawdown_nano total_deposited_nano max_drawdown_ppm : Nat) : Bool :=
  if !drawdown_known || total_deposited_nano == 0 then false
  else decide (max_drawdown_nano * 1000000 ≤ max_drawdown_ppm * total_deposited_nano)

/-! System One observed-event label threshold predicates (engine/systemone-calibration.ts).
The list reduction/windowing stays in the host/Blood; these are the pure integer
comparisons each label applies to the chosen entry/peak/last points. -/

def drain_collapsed (last peak : Nat) : Bool :=
  decide (last * 2 < peak)

def drain_cleared (last entry peak : Nat) : Bool :=
  decide (entry * 4 ≤ last * 5) && decide (peak * 4 ≤ last * 5)

def wash_peak_at_least_5 (peak_vol peak_tvl : Nat) : Bool :=
  decide (peak_tvl * 5 ≤ peak_vol)

def wash_collapsed (last_vol last_tvl peak_vol peak_tvl : Nat) : Bool :=
  decide (last_vol * peak_tvl * 4 ≤ peak_vol * last_tvl)

def wash_peak_below_2 (peak_vol peak_tvl : Nat) : Bool :=
  decide (peak_vol < peak_tvl * 2)

def spike_peak_at_least_500 (peak_fees peak_tvl : Nat) : Bool :=
  decide (peak_tvl ≤ peak_fees * 73)

def spike_collapsed (last_fees last_tvl peak_fees peak_tvl : Nat) : Bool :=
  decide (last_fees * peak_tvl * 4 ≤ peak_fees * last_tvl)

def spike_peak_below_100 (peak_fees peak_tvl : Nat) : Bool :=
  decide (peak_fees * 365 < peak_tvl)
/-! ## TA indicator fixed-point decisions (TA slice)

Fixed-point mirrors of the Blood `exit-ta-guards` additions: micro-USD
Fibonacci support state (`ta_fib_support_state`), ATH bid-ask proximity
(`ta_ath_bidask_proximity`). The float indicator series (Bollinger sqrt, MACD
EMA, Supertrend ATR, geometric width pow/log) stay TypeScript. -/

def ta_fib_level_num (high low r : Nat) : Nat :=
  10000 * high - r * (high - low)

def ta_fib_support_bps (high low current : Nat) : Nat :=
  if high ≤ low ∨ low = 0 then 0
  else if ta_fib_level_num high low 3820 ≤ 10000 * current then 3820
  else if ta_fib_level_num high low 5000 ≤ 10000 * current then 5000
  else if ta_fib_level_num high low 6180 ≤ 10000 * current then 6180
  else if ta_fib_level_num high low 7860 ≤ 10000 * current then 7860
  else 0

def ta_fib_broken (high low current : Nat) : Bool :=
  decide (high > low) && decide (10000 * current < ta_fib_level_num high low 7860)

def ta_fib_at_fib (high low current : Nat) : Bool :=
  let r := ta_fib_support_bps high low current
  decide (r ≠ 0) && decide (500000 * current ≤ 51 * ta_fib_level_num high low r)

def ta_fib_at_support (high low current : Nat) (pct : Bool) : Bool :=
  decide (high > low) && !ta_fib_broken high low current &&
    (ta_fib_at_fib high low current || pct)

def ta_ath_bidask_proximity (current ath : Nat) (known : Bool) : Bool :=
  known && decide (0 < ath) && decide (19 * ath ≤ 20 * current)

/-! ## Range-stats integer counters (range-stats family) -/

structure RangeStatsAdvance where
  in_range_ms : Nat
  tracked_ms : Nat
  last_observed_at_ms : Nat

def range_stats_advance (has_prev : Bool) (prev_in prev_tracked prev_last now : Nat)
    (in_range : Bool) : RangeStatsAdvance :=
  if !has_prev then ⟨0, 0, now⟩
  else
    let elapsed := if now > prev_last then now - prev_last else 0
    ⟨prev_in + (if in_range then elapsed else 0), prev_tracked + elapsed, max prev_last now⟩

def range_stats_trusted (has_stats : Bool) (tracked : Nat) (in_range_valid : Bool)
    (min_tracked : Nat) : Bool :=
  has_stats && decide (0 < tracked) && in_range_valid &&
    !(decide (0 < min_tracked) && decide (tracked < min_tracked))

/-! ## System One pure advisory math (fixed-point) -/

def systemone_drain_label (entry peak last count : Nat) : Nat :=
  if count < 2 ∨ entry = 0 ∨ peak = 0 ∨ last = 0 then 0
  else if 2 * last < peak then 2
  else if 4 * entry ≤ 5 * last ∧ 4 * peak ≤ 5 * last then 1
  else 0

def systemone_wash_label (peak last count : Nat) : Nat :=
  if count < 2 then 0
  else if 5000000 ≤ peak ∧ 4 * last ≤ peak then 2
  else if peak < 2000000 then 1
  else 0

def systemone_spike_label (peak last count : Nat) : Nat :=
  if count < 2 then 0
  else if 50000 ≤ peak ∧ 4 * last ≤ peak then 2
  else if peak < 10000 then 1
  else 0

structure StressHalveResult where
  halved : Bool
  floored : Bool
  size_micro : Nat

def systemone_stress_halve (paper enabled ok : Bool) (stress threshold full minSize : Nat) :
    StressHalveResult :=
  let halved := paper && enabled && ok && decide (threshold ≤ stress)
  if !halved then ⟨false, false, full⟩
  else
    let floor := min minSize full
    let floored := decide (full < 2 * floor)
    let half := (full + 1) / 2
    ⟨true, floored, if floored then floor else half⟩

def systemone_within_daily_budget (budget spend : Nat) : Bool :=
  budget = 0 || decide (spend ≤ budget)

def systemone_chunk_count (count maxPerCall : Nat) : Nat :=
  let limit := if 1 ≤ maxPerCall then maxPerCall else 1
  if count = 0 then 0 else (count + limit - 1) / limit

def systemone_volatility_bucket (has : Bool) (milli : Int) : Nat :=
  if !has then 0
  else
    let value := if milli < 0 then 0 else milli.toNat
    if value < 2000 then 1 else if value < 6000 then 2
    else if value < 15000 then 3 else 4

def systemone_drift_bucket (has : Bool) (bins : Int) : Nat :=
  if !has then 0
  else if bins ≤ -20 then 1 else if bins ≤ -8 then 2 else if bins < -3 then 3
  else if bins ≤ 3 then 4 else if bins < 8 then 5 else if bins ≤ 20 then 6 else 7


/-! ## Derived capital policy (AX-CAP, `engine/capital-policy.ts` / `engine/capital-policy-integer.ts`)

Integer micro-USD / basis-point twin of `deriveCapitalPolicy`:

  overheadFloor        = ceil(fixedOverheadMicro × overheadMultipleBps / (10000 − prepSlippageBps))
  minTicketFloorMicro  = max(staticMinTicketFloorMicro, overheadFloor)
  rawTicketMicro       = floor(equityMicro × perPositionBps / 10000)
  ticketMicro          = clamp(rawTicketMicro, minTicketFloorMicro, staticCeilingMicro)
  deployedCeilingMicro = floor(equityMicro × deployedBps / 10000)
  maxPositions         = clamp(floor(deployedCeilingMicro / ticketMicro), 1, staticMaxPositions)

Status codes: 0 = off, 1 = derived, 2 = refused. Binding codes: 0 = none,
1 = per-position-pct, 2 = min-ticket-floor, 3 = static-ticket-ceiling.
Degenerate inputs fail closed (`status = 2`, zeroed outputs) — never a dust
ticket. The floor uses ceiling division so the overhead floor never
under-protects by one micro-USD; the static minimum ticket floor is a lower
bound (`>= 0`, negative refuses) and can only raise the floor, never lower it. -/

structure CapitalPolicyResult where
  status : Nat
  binding : Nat
  minTicketFloorMicro : Int
  ticketMicro : Int
  deployedCeilingMicro : Int
  maxPositions : Int
  deriving DecidableEq, Repr

def capital_policy_off : CapitalPolicyResult :=
  { status := 0, binding := 0, minTicketFloorMicro := 0, ticketMicro := 0,
    deployedCeilingMicro := 0, maxPositions := 0 }

def capital_policy_refused : CapitalPolicyResult :=
  { status := 2, binding := 0, minTicketFloorMicro := 0, ticketMicro := 0,
    deployedCeilingMicro := 0, maxPositions := 0 }

/-- Overhead-only ticket floor: `ceil(fixed × multiple / (10000 − prep))`. -/
def cap_overhead_floor
    (fixed_overhead_micro overhead_multiple_bps prep_slippage_bps : Nat) : Nat :=
  ceil_div (fixed_overhead_micro * overhead_multiple_bps) (10000 - prep_slippage_bps)

/-- Effective minimum ticket floor: `max(static floor, overhead floor)`. The
static minimum is a lower bound, never a reduction. -/
def cap_min_ticket_floor
    (fixed_overhead_micro overhead_multiple_bps prep_slippage_bps
      static_floor : Nat) : Nat :=
  max static_floor
    (cap_overhead_floor fixed_overhead_micro overhead_multiple_bps prep_slippage_bps)

def cap_ticket_raw (equity_micro per_position_bps : Nat) : Nat :=
  (equity_micro * per_position_bps) / 10000

def cap_deployed_ceiling (equity_micro deployed_bps : Nat) : Nat :=
  (equity_micro * deployed_bps) / 10000

def cap_ticket_clamped (raw_ticket floor ceiling : Nat) : Nat :=
  min (max raw_ticket floor) ceiling

def cap_max_positions_clamped (deployed ticket static_max_positions : Nat) : Nat :=
  min (max (deployed / ticket) 1) static_max_positions

def capital_policy_valid_inputs
    (equity_micro per_position_bps deployed_bps static_max_positions
      static_ceiling_micro fixed_overhead_micro overhead_multiple_bps
      prep_slippage_bps static_min_ticket_floor_micro : Int)
    (overhead_known : Bool) : Bool :=
  overhead_known && decide (0 < equity_micro) && decide (0 < fixed_overhead_micro) &&
    decide (0 < overhead_multiple_bps) && decide (0 ≤ prep_slippage_bps) &&
    decide (prep_slippage_bps < 10000) &&
    decide (0 < per_position_bps) && decide (per_position_bps ≤ 10000) &&
    decide (0 < deployed_bps) && decide (deployed_bps ≤ 10000) &&
    decide (per_position_bps ≤ deployed_bps) &&
    decide (1 ≤ static_max_positions) && decide (0 < static_ceiling_micro) &&
    decide (0 ≤ static_min_ticket_floor_micro)

/-- The fully derived result once the input shape and ceiling floor are proven
valid. Always `status = 1`. -/
def derive_capital_policy_derived
    (equity_micro per_position_bps deployed_bps static_max_positions
      static_ceiling_micro fixed_overhead_micro overhead_multiple_bps
      prep_slippage_bps static_min_ticket_floor_micro : Nat) : CapitalPolicyResult :=
  let floor_micro :=
    cap_min_ticket_floor fixed_overhead_micro overhead_multiple_bps prep_slippage_bps
      static_min_ticket_floor_micro
  let raw_ticket := cap_ticket_raw equity_micro per_position_bps
  let ticket := cap_ticket_clamped raw_ticket floor_micro static_ceiling_micro
  let deployed := cap_deployed_ceiling equity_micro deployed_bps
  let max_positions := cap_max_positions_clamped deployed ticket static_max_positions
  let binding :=
    if raw_ticket < floor_micro then 2
    else if raw_ticket > static_ceiling_micro then 3
    else 1
  { status := 1, binding := binding, minTicketFloorMicro := Int.ofNat floor_micro,
    ticketMicro := Int.ofNat ticket, deployedCeilingMicro := Int.ofNat deployed,
    maxPositions := Int.ofNat max_positions }

/-- Validated micro-USD arithmetic: refuses when the static ceiling sits below
the effective floor or when the deployment ceiling cannot fund one ticket. -/
def derive_capital_policy_core
    (equity_micro per_position_bps deployed_bps static_max_positions
      static_ceiling_micro fixed_overhead_micro overhead_multiple_bps
      prep_slippage_bps static_min_ticket_floor_micro : Nat) : CapitalPolicyResult :=
  let floor_micro :=
    cap_min_ticket_floor fixed_overhead_micro overhead_multiple_bps prep_slippage_bps
      static_min_ticket_floor_micro
  if static_ceiling_micro < floor_micro then capital_policy_refused
  else
    let raw_ticket := cap_ticket_raw equity_micro per_position_bps
    let ticket := cap_ticket_clamped raw_ticket floor_micro static_ceiling_micro
    let deployed := cap_deployed_ceiling equity_micro deployed_bps
    if deployed < ticket then capital_policy_refused
    else
      derive_capital_policy_derived equity_micro per_position_bps deployed_bps
        static_max_positions static_ceiling_micro fixed_overhead_micro
        overhead_multiple_bps prep_slippage_bps static_min_ticket_floor_micro

/-- Integer micro-USD derived capital policy kernel. `static_min_ticket_floor_micro`
is the 11th parameter; negative values fail closed. -/
def derive_capital_policy
    (enabled : Bool)
    (equity_micro per_position_bps deployed_bps static_max_positions
      static_ceiling_micro fixed_overhead_micro overhead_multiple_bps
      prep_slippage_bps : Int)
    (overhead_known : Bool)
    (static_min_ticket_floor_micro : Int) : CapitalPolicyResult :=
  if !enabled then capital_policy_off
  else if capital_policy_valid_inputs equity_micro per_position_bps deployed_bps
      static_max_positions static_ceiling_micro fixed_overhead_micro
      overhead_multiple_bps prep_slippage_bps static_min_ticket_floor_micro overhead_known then
    derive_capital_policy_core equity_micro.toNat per_position_bps.toNat
      deployed_bps.toNat static_max_positions.toNat static_ceiling_micro.toNat
      fixed_overhead_micro.toNat overhead_multiple_bps.toNat prep_slippage_bps.toNat
      static_min_ticket_floor_micro.toNat
  else capital_policy_refused


/-! ## LP risk-budget and fractional-Kelly sizing (`engine/lp-position-sizing.ts`)

Integer micro-USD / basis-point twin of the two opt-in LP sizing ceilings:
`computeRiskBudgetSizeUsd` and `computeFractionalKellyScale`. The throttle is
shrink-only: the Kelly multiplier never exceeds 10000 bps and the final size
never exceeds the caller's static ticket ceiling. A risk budget of 0 or an
unknown stop makes the risk cap non-binding and reports the static ceiling.

`kelly_edge_positive` is the exact cross-multiplied Kelly edge
`win_bps × avg_win_bps > (10000 − win_bps) × avg_loss_bps`; the payoff ratio is
`avg_win_bps / avg_loss_bps`. Degenerate legs keep the honest direction without
a division by zero: no losses caps at the max scale, no wins throttles to the
min scale. -/

structure RiskBudgetKellyResult where
  riskBudgetSizeMicroUsd : Nat
  kellyMultiplierBps : Nat
  finalSizeMicroUsd : Nat
  deriving DecidableEq, Repr

/-- Multiplier clamp: `[min_scale, max_scale]`. -/
def kelly_clamp_bps (value min_scale max_scale : Nat) : Nat :=
  min (max value min_scale) max_scale

/-- Clamped minimum scale: at most 1.0 (10000 bps). -/
def kelly_min_scale_bps (min_scale_bps : Nat) : Nat :=
  min min_scale_bps 10000

/-- Clamped maximum scale: at least the minimum, at most 1.0 (10000 bps). -/
def kelly_max_scale_bps (min_scale_bps max_scale_bps : Nat) : Nat :=
  min (max max_scale_bps (kelly_min_scale_bps min_scale_bps)) 10000

/-- Clamped conservative Kelly fraction: `[0.05, 0.5]` in bps. -/
def kelly_fraction_bps_of (fraction_bps : Nat) : Nat :=
  min (max fraction_bps 500) 5000

/-- Strictly positive measured edge (cross-multiplied, no division). -/
def kelly_edge_positive (win_bps win_return_bps loss_return_bps : Nat) : Bool :=
  (10000 - win_bps) * loss_return_bps < win_bps * win_return_bps

/-- Risk-budget ceiling. Disabled when `risk_bps = 0` or `stop_bps = 0`: the cap
is non-binding and reports the static ceiling. Enabled: subtract the fixed
overhead from `floor(equity × risk_bps / 10000)` (floored at zero), divide by
the loss distance, and cap at equity. -/
def risk_budget_size_micro
    (equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
      overhead_micro : Nat) : Nat :=
  if risk_bps = 0 || stop_bps = 0 then
    static_ceiling_micro
  else
    let gross := (equity_micro * risk_bps) / 10000
    let risk := gross - overhead_micro
    let loss := stop_bps + cost_bps
    if risk = 0 || loss = 0 then 0
    else min equity_micro ((risk * 10000) / loss)

/-- Fractional-Kelly multiplier in bps. An insufficient sample is a no-op
(10000); a measured non-positive edge throttles to the minimum; a positive
edge uses `floor(fullKellyBps × fractionBps / 10000)` clamped to
`[minScale, maxScale]` with `maxScale <= 10000`. -/
def kelly_multiplier_bps
    (win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat) : Nat :=
  if min_samples = 0 || sample_count < min_samples then
    10000
  else
    let win := min win_bps 10000
    let min_scale := kelly_min_scale_bps min_scale_bps
    let max_scale := kelly_max_scale_bps min_scale_bps max_scale_bps
    let fraction := kelly_fraction_bps_of fraction_bps
    if loss_return_bps = 0 then
      if win_return_bps = 0 then
        if 5000 < win then max_scale else min_scale
      else if win = 0 then min_scale else max_scale
    else if win_return_bps = 0 then
      min_scale
    else if !kelly_edge_positive win win_return_bps loss_return_bps then
      min_scale
    else
      let edge := win * win_return_bps - (10000 - win) * loss_return_bps
      let full := (10000 * edge) / (loss_return_bps * win_return_bps)
      let fractional := (full * fraction) / 10000
      kelly_clamp_bps fractional min_scale max_scale

/-- Integer micro-USD / bps risk-budget + fractional-Kelly sizing kernel. -/
def risk_budget_kelly
    (equity_micro static_ceiling_micro risk_bps stop_bps cost_bps overhead_micro
      win_bps win_return_bps loss_return_bps fraction_bps sample_count min_samples
      min_scale_bps max_scale_bps : Nat) : RiskBudgetKellyResult :=
  let risk_size :=
    risk_budget_size_micro equity_micro static_ceiling_micro risk_bps stop_bps cost_bps
      overhead_micro
  let multiplier :=
    kelly_multiplier_bps win_bps win_return_bps loss_return_bps fraction_bps sample_count
      min_samples min_scale_bps max_scale_bps
  let base := min static_ceiling_micro risk_size
  { riskBudgetSizeMicroUsd := risk_size, kellyMultiplierBps := multiplier,
    finalSizeMicroUsd := (base * multiplier) / 10000 }


/-! ## Wave-riding exit state machine (Issue #554, `engine/wave-riding-exit.ts` / `engine/wave-riding-exit-integer.ts`)

Integer bps/ms ladder/hard-stop/security-sovereignty/stagnant-time-stop
kernel twin of the wave-riding exit state machine (`engine/wave-riding-exit.ts`
/ `engine/wave-riding-exit-integer.ts`) with a four-stage TP ladder (stages
0..3). It intentionally omits the float flow/volume `EXIT:wave-exhaustion`
branch and uses `hold` on invalid config. Safety sovereignty is explicit:
a security breach exits unconditionally (even if the rest of the config is
degenerate), then invalid config holds with `invalid-config` and the prior
state unchanged, then a valid config checks the hard stop first, the
ratcheting trailing floor second, and the stagnant time stop last.

Codes:
  action: 0 = hold, 1 = exit
  reason: 0 none, 1 security-breach, 2 hard-stop, 3 wave-trailing-stop,
          4 stagnant-time-stop, 5 invalid-config
State invariants: `nextPeakBps >= prevPeakBps`, `nextStage >= prevStage`,
`nextFloorBps >= prevFloorBps`, and once armed the machine stays armed. -/

structure WaveRidingResult where
  action : Nat
  reason : Nat
  nextPeakBps : Int
  nextStage : Nat
  nextFloorBps : Int
  nextArmed : Bool
  deriving DecidableEq, Repr

def wave_riding_valid_config
    (hard_stop_loss_bps tp1_bps tp2_bps tp3_bps
      soft_giveback_bps tight_giveback_bps : Nat) : Bool :=
  decide (1 ≤ hard_stop_loss_bps) && decide (hard_stop_loss_bps ≤ 10000) &&
    decide (tp1_bps ≤ tp2_bps) && decide (tp2_bps ≤ tp3_bps) &&
    decide (1 ≤ tight_giveback_bps) && decide (tight_giveback_bps ≤ soft_giveback_bps)

def wave_riding_valid_state (prev_peak_bps prev_floor_bps : Int)
    (prev_stage : Nat) : Bool :=
  decide (prev_floor_bps ≤ prev_peak_bps) && decide (prev_stage ≤ 3)

def wave_riding_valid_inputs
    (prev_peak_bps prev_floor_bps : Int) (prev_stage : Nat)
    (hard_stop_loss_bps tp1_bps tp2_bps tp3_bps
      soft_giveback_bps tight_giveback_bps : Nat) : Bool :=
  wave_riding_valid_config hard_stop_loss_bps tp1_bps tp2_bps tp3_bps
      soft_giveback_bps tight_giveback_bps &&
    wave_riding_valid_state prev_peak_bps prev_floor_bps prev_stage

def wave_riding_reached_stage
    (pnl_bps : Int) (tp1_bps tp2_bps tp3_bps : Nat) : Nat :=
  if decide (Int.ofNat tp3_bps ≤ pnl_bps) then 3
  else if decide (Int.ofNat tp2_bps ≤ pnl_bps) then 2
  else if decide (Int.ofNat tp1_bps ≤ pnl_bps) then 1
  else 0

def wave_riding_giveback_bps
    (peak_bps : Int) (tp3_bps soft_giveback_bps tight_giveback_bps : Nat) : Nat :=
  if decide (Int.ofNat tp3_bps ≤ peak_bps) then tight_giveback_bps else soft_giveback_bps

def wave_riding_step
    (security_breach : Bool)
    (pnl_bps prev_peak_bps : Int)
    (prev_stage : Nat)
    (prev_floor_bps : Int)
    (prev_armed : Bool)
    (hold_ms hard_stop_loss_bps tp1_bps tp2_bps tp3_bps
      soft_giveback_bps tight_giveback_bps stagnant_ms : Nat)
    (stagnant_min_pnl_bps : Int) : WaveRidingResult :=
  if security_breach then
    { action := 1, reason := 1, nextPeakBps := prev_peak_bps, nextStage := prev_stage,
      nextFloorBps := prev_floor_bps, nextArmed := prev_armed }
  else if !wave_riding_valid_inputs prev_peak_bps prev_floor_bps prev_stage
      hard_stop_loss_bps tp1_bps tp2_bps tp3_bps soft_giveback_bps tight_giveback_bps then
    { action := 0, reason := 5, nextPeakBps := prev_peak_bps, nextStage := prev_stage,
      nextFloorBps := prev_floor_bps, nextArmed := prev_armed }
  else
    let next_peak := max prev_peak_bps pnl_bps
    let next_stage := max prev_stage
      (wave_riding_reached_stage pnl_bps tp1_bps tp2_bps tp3_bps)
    let next_armed := prev_armed || decide (1 ≤ next_stage)
    let should_ratchet := next_armed || decide (0 < next_peak)
    let giveback :=
      wave_riding_giveback_bps next_peak tp3_bps soft_giveback_bps tight_giveback_bps
    let candidate_floor := next_peak - Int.ofNat giveback
    let next_floor :=
      if should_ratchet then max prev_floor_bps candidate_floor else prev_floor_bps
    let next_state :=
      { action := 0, reason := 0, nextPeakBps := next_peak, nextStage := next_stage,
        nextFloorBps := next_floor, nextArmed := next_armed }
    if pnl_bps ≤ -(Int.ofNat hard_stop_loss_bps) then
      { next_state with action := 1, reason := 2 }
    else if next_armed && decide (pnl_bps ≤ next_floor) then
      { next_state with action := 1, reason := 3 }
    else if decide (stagnant_ms ≤ hold_ms) && decide (pnl_bps < stagnant_min_pnl_bps) then
      { next_state with action := 1, reason := 4 }
    else next_state


/-! ## Net-EV entry verdict (`engine/net-ev-entry.ts` / `engine/net-ev-entry-integer.ts`)

Integer micro-USD / basis-point twin of `scoreNetEvEntry`. Fail-closed:
unknown inputs yield `unknown-ev` (never `allow`), invalid negative ratio
config rejects without allowing, then the net-EV floor is checked first and
the fee/cost ratio second.

Two explicit contract differences versus float `scoreNetEvEntry`:
  - `min_fee_to_cost_ratio_bps < 0` rejects as `invalid-config`;
  - `fees`/`il`/`cost` are arbitrary `Int` here, whereas `scoreNetEvEntry`
    constrains the float inputs `>= 0`.

Codes:
  status: 0 = allow, 1 = reject, 2 = unknown-ev
  reject reason: 0 none, 1 unknown-inputs, 2 net-ev-below-floor,
                 3 fee-to-cost-below-floor, 4 invalid-config
The ratio check is exact integer cross-multiplication with a zero-cost
subcase: when `min_fee_to_cost_ratio_bps > 0`, a positive fee stream against
zero cost passes (infinite ratio), while zero fees against zero cost fails
closed. -/

structure NetEvResult where
  status : Nat
  reason : Nat
  netEvMicro : Option Int
  deriving DecidableEq, Repr

def net_ev_inputs_known (fees_known il_known cost_known : Bool) : Bool :=
  fees_known && il_known && cost_known

def net_ev_valid_config (min_fee_to_cost_ratio_bps : Int) : Bool :=
  decide (0 ≤ min_fee_to_cost_ratio_bps)

def net_ev_ratio_ok
    (expected_fees_micro round_trip_cost_micro min_fee_to_cost_ratio_bps : Int) : Bool :=
  if decide (min_fee_to_cost_ratio_bps ≤ 0) then true
  else if decide (0 < expected_fees_micro) then
    if decide (round_trip_cost_micro ≤ 0) then true
    else decide (round_trip_cost_micro * min_fee_to_cost_ratio_bps ≤
      expected_fees_micro * 10000)
  else false

def net_ev_verdict
    (fees_known il_known cost_known : Bool)
    (expected_fees_micro expected_il_micro round_trip_cost_micro : Int)
    (min_net_micro min_fee_to_cost_ratio_bps : Int) : NetEvResult :=
  if !net_ev_inputs_known fees_known il_known cost_known then
    { status := 2, reason := 1, netEvMicro := none }
  else if !net_ev_valid_config min_fee_to_cost_ratio_bps then
    { status := 1, reason := 4,
      netEvMicro := some (expected_fees_micro - expected_il_micro - round_trip_cost_micro) }
  else
    let net_ev := expected_fees_micro - expected_il_micro - round_trip_cost_micro
    if net_ev < min_net_micro then
      { status := 1, reason := 2, netEvMicro := some net_ev }
    else if !net_ev_ratio_ok expected_fees_micro round_trip_cost_micro
        min_fee_to_cost_ratio_bps then
      { status := 1, reason := 3, netEvMicro := some net_ev }
    else
      { status := 0, reason := 0, netEvMicro := some net_ev }

/-- Guarded sub-dust burn verdict (`engine/ata-dust-burn.ts`, Lean twin of the
Blood `ata-reclaim` kernel): 0 allows the burn+close, every other code is the
first failing safety guard. Unknown valuation, an uninspected Token-2022 mint,
unproven bot provenance and every active reference arrive as `false` and REFUSE
(fail-closed). Kernel inputs are the projected integer facts; RPC, transaction
construction and signing stay TypeScript. -/
def ata_dust_burn_verdict
    (enabled valuation_known : Bool)
    (dust_lamports max_dust_lamports dust_usd_micros max_dust_usd_micros : Nat)
    (is_major is_frozen token2022_safe in_open_position in_active_settlement
      in_pending_fee_conversion is_bot_managed : Bool) : Nat :=
  if !enabled then 1
  else if !valuation_known then 2
  else if is_major then 3
  else if is_frozen then 4
  else if !token2022_safe then 5
  else if in_open_position then 6
  else if in_active_settlement then 7
  else if in_pending_fee_conversion then 8
  else if !is_bot_managed then 9
  else if dust_lamports > max_dust_lamports then 10
  else if dust_usd_micros > max_dust_usd_micros then 11
  else 0

/-! ## Auto-learning dev-blocklist on confirmed rug (Wave B) -/

/-- Quarantine eligibility for an auto-learned deployer block: auto-learn must
be enabled, the rug must be CONFIRMED, the deployer (mint authority) must be
known, and neither the manual allowlist nor the major/system projection may
exempt it. Mirrors `evaluateDevBlocklistQuarantine` in
`engine/dev-blocklist.ts`. -/
def dev_blocklist_quarantines
    (enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system : Bool) : Bool :=
  enabled && confirmed_rug && deployer_known && !manually_allowlisted &&
    !is_major_or_system

/-- Expiry to persist: a quarantining learn stores at least `now_ms + ttl_ms`
and never shortens a longer existing expiry (`max`); a skipped verdict leaves
the existing value byte-identical. -/
def dev_blocklist_new_expiry
    (enabled confirmed_rug deployer_known manually_allowlisted is_major_or_system : Bool)
    (now_ms ttl_ms existing_expires_at_ms : Nat) : Nat :=
  if dev_blocklist_quarantines enabled confirmed_rug deployer_known manually_allowlisted
      is_major_or_system then
    max existing_expires_at_ms (now_ms + ttl_ms)
  else
    existing_expires_at_ms
