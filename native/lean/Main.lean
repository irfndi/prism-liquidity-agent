import PrismFormal.Kernels

/-!
# prism-kernels probe CLI

Replaces the former Bend subprocess probes (`bend probe.bend` importing
kernels.bend). Internal Lean-only helpers (`natCmp`, an Ordering helper used
by `nudge_thr`, and `main_pin`, exposed as the `main` pin probe) have no
separate TS counterpart; every TS-backed kernel is dispatched below. One
native binary, argv in/out:

  prism-kernels <kernel> <args...>

Nat args are decimal strings, Bool args are `true`/`false`. Prints the result
(`123` or `true`/`false`) on stdout, exit 0. Unknown kernel/arity/arg exits 2.
Callers (TS parity harness) treat any failure as "kernel
unavailable" and fall back natively — same fail-open contract as Bend.
-/

private def parseNat (s : String) : Option Nat :=
  if s.isEmpty || !(s.all fun c => c.isDigit) then none else s.toNat?

private def parseBool (s : String) : Option Bool :=
  match s with
  | "true" => some true
  | "false" => some false
  | _ => none

/-- Signed decimal integer, e.g. "-3" or "12" (rebalanceDirectionOk delta). -/
private def parseNatArg (args : List String) (i : Nat) : Option Nat := do
  let s ← (args.drop i).head?
  parseNat s

private def parseBoolArg (args : List String) (i : Nat) : Option Bool := do
  let s ← (args.drop i).head?
  parseBool s

private def parseSigned (s : String) : Option Int :=
  if s.startsWith "-" then
    let body := (s.drop 1).toString
    if body.isEmpty || !(body.all fun c => c.isDigit) then
      none
    else
      (parseNat body).map fun n => 0 - Int.ofNat n
  else
    (parseNat s).map fun n => Int.ofNat n

private def parseOptNat (s : String) : Option (Option Nat) :=
  if s == "none" then some none else (parseNat s).map some

private def parseOptSigned (s : String) : Option (Option Int) :=
  if s == "none" then some none else (parseSigned s).map some

private def renderOptNat : Option Nat → String
  | none => "none"
  | some n => toString n

private def renderOptSigned : Option Int → String
  | none => "none"
  | some n => toString n

private def renderOptPair : Option (Nat × Nat) → String
  | none => "none"
  | some (a, b) => s!"{a}:{b}"

private def renderOptSignedPair : Option (Int × Int) → String
  | none => "none"
  | some (a, b) => s!"{a}:{b}"

/-- Proposal execution modes (`AgentProposalMode`): string form used by the probe CLI. -/
private def parseProposalMode (s : String) : Option ProposalMode :=
  match s with
  | "autonomous" => some ProposalMode.autonomous
  | "supervised" => some ProposalMode.supervised
  | _ => none

/-- Decision actions (`ActionType`): string form used by the probe CLI. -/
private def parseAction (s : String) : Option Action :=
  match s with
  | "ENTER" => some Action.ENTER
  | "REBALANCE" => some Action.REBALANCE
  | "EXIT" => some Action.EXIT
  | "HOLD" => some Action.HOLD
  | _ => none

private def parseNatList : List String → Option (List Nat)
  | [] => some []
  | a :: rest => do
      let x ← parseNat a
      let xs ← parseNatList rest
      return x :: xs

private def parseSignedList : List String → Option (List Int)
  | [] => some []
  | a :: rest => do
      let x ← parseSigned a
      let xs ← parseSignedList rest
      return x :: xs

private def renderSignedList (xs : List Int) : String :=
  match xs with
  | [] => ""
  | [x] => toString x
  | x :: rest => s!"{x},{renderSignedList rest}"

private def renderTremorState (s : TremorState) : String :=
  let sev := match s.severeHitAt with | none => "none" | some t => toString t
  let dip := if s.inDip then "true" else "false"
  let recovered := if s.hasRecoveredSinceArm then "true" else "false"
  s!"{dip}|{sev}|{recovered}|{renderSignedList s.timestamps}"

private def renderTremorResult (r : TremorStepResult) : String :=
  let ex := if r.exit then "true" else "false"
  let armed := if r.armed then "true" else "false"
  s!"{ex}|{r.reason}|{r.tremorCount}|{armed}|{renderTremorState r.state}"

/-- Alternating `kind flag` TLV entries (Token-2022 extension type + decoded
payload condition) for the token2022 probes. -/
private def parseNatPairList : List String → Option (List (Nat × Bool))
  | [] => some []
  | a :: b :: rest => do
      let kind ← parseNat a
      let flag ← parseBool b
      let xs ← parseNatPairList rest
      return (kind, flag) :: xs
  | _ => none

private def runN1 (f : Nat → Nat) : List String → Option String
  | [a] => do
      let x ← parseNat a
      return toString (f x)
  | _ => none

private def runN2 (f : Nat → Nat → Nat) : List String → Option String
  | [a, b] => do
      let x ← parseNat a
      let y ← parseNat b
      return toString (f x y)
  | _ => none

private def runN3 (f : Nat → Nat → Nat → Nat) : List String → Option String
  | [a, b, c] => do
      let x ← parseNat a
      let y ← parseNat b
      let z ← parseNat c
      return toString (f x y z)
  | _ => none

private def runB2N1 (f : Bool → Bool → Nat → Bool) : List String → Option String
  | [a, b, c] => do
      let x ← parseBool a
      let y ← parseBool b
      let z ← parseNat c
      return toString (f x y z)
  | _ => none

private def runKernel : String → List String → Option String
  -- The 300 pin.
  | "conf_ceiling_fee_milli", [] => some (toString conf_ceiling_fee_milli)
  | "main", [] => some (toString main_pin)
  -- Pure-Nat kernels.
  | "clamp_thr", args => runN3 clamp_thr args
  | "nudge_thr", [a, b, c, d] => do
      let cur ← parseNat a
      let tgt ← parseNat b
      let num ← parseNat c
      let den ← parseNat d
      return toString (nudge_thr cur tgt num den)
  | "fee_ratio_zero", args => runN1 fee_ratio_zero args
  | "fee_ratio_nz", args => runN2 fee_ratio_nz args
  | "fee_ratio", args => runN2 fee_ratio args
  | "net_withdrawn", args => runN2 net_withdrawn args
  | "entry_overhead_c", args => runN2 entry_overhead_c args
  | "min_ticket_blocks", [a, b] => do
      let size ← parseNat a
      let minimum ← parseNat b
      return toString (min_ticket_blocks size minimum)
  | "dlmm_bin_array_rent_lamports", [] => some (toString dlmm_bin_array_rent_lamports)
  | "new_bin_array_rent_lamports", [a] => do
      let count ← parseNat a
      return toString (new_bin_array_rent_lamports count)
  | "new_bin_array_rent_abort", [a, b] => do
      let enabled ← parseBool a
      let count ← parseNat b
      return toString (new_bin_array_rent_abort enabled count)
  | "exit_impact_blocks", [a, b, c] => do
      let spot ← parseNat a
      let quoted ← parseNat b
      let maxBps ← parseNat c
      return toString (exit_impact_blocks spot quoted maxBps)
  | "budget_skips", [a, b, c] => do
      let budget ← parseNat a
      let elapsed ← parseNat b
      let held ← parseBool c
      return toString (budget_skips budget elapsed held)
  | "break_even_days", args => runN2 break_even_days args
  | "break_even_hold_h", args => runN3 break_even_hold_h args
  | "round_div", args => runN2 round_div args
  | "conf_flat", args => runN1 conf_flat args
  | "with_hard_floor", args => runN2 with_hard_floor args
  | "equity_cents", args => runN3 equity_cents args
  | "equity_peak_c", args => runN2 equity_peak_c args
  | "drawdown_milli", args => runN2 drawdown_milli args
  | "pool_admitted", [a, b] => do
      let x ← parseNat a
      let y ← parseNat b
      return toString (pool_admitted x y)
  | "active_count", args => runN3 active_count args
  | "ta_hold_ok", [a, b] => do
      let x ← parseNat a
      let y ← parseNat b
      return toString (ta_hold_ok x y)
  | "ta_rsi_trips", [a, b] => do
      let x ← parseNat a
      let y ← parseNat b
      return toString (ta_rsi_trips x y)
  | "ta_maturity_rt_h", [a, b, c, d] => do
      let w ← parseNat a
      let x ← parseNat b
      let y ← parseNat c
      let z ← parseNat d
      return toString (ta_maturity_rt_h w x y z)
  | "ta_maturity_dynamic_h", [a, b, c, d] => do
      let w ← parseNat a
      let x ← parseNat b
      let y ← parseNat c
      let z ← parseNat d
      return toString (ta_maturity_dynamic_h w x y z)
  | "yield_regression_fires", [a, b, c] => do
      let x ← parseNat a
      let y ← parseNat b
      let z ← parseNat c
      return toString (yield_regression_fires x y z)
  | "lane_cap_allows", [a, b] => do
      let x ← parseNat a
      let y ← parseNat b
      return toString (lane_cap_allows x y)
  -- Bool-led kernels.
  | "fee_known", [a] => do
      let x ← parseBool a
      return toString (fee_known x)
  | "enter_blocked", [a, b, c, d] => do
      let il ← parseBool a
      let k ← parseBool b
      let r ← parseNat c
      let f ← parseNat d
      return toString (enter_blocked il k r f)
  | "drift_rejects", [a, b, c] => do
      let neg ← parseBool a
      let mag ← parseNat b
      let fl ← parseNat c
      return toString (drift_rejects neg mag fl)
  | "fee_exit_fires", [a, b, c, d] => do
      let known ← parseBool a
      let mature ← parseBool b
      let binKnown ← parseBool c
      let ratio ← parseNat d
      return toString (fee_exit_fires known mature binKnown ratio)
  | "accrual_allowed", [a, b, c] => do
      let p ← parseBool a
      let o ← parseBool b
      let d ← parseBool c
      return toString (accrual_allowed p o d)
  | "ta_exhausted", [a, b, c] => do
      let x ← parseBool a
      let y ← parseBool b
      let z ← parseBool c
      return toString (ta_exhausted x y z)
  | "ta_enter_blocked", [a, b, c, d] => do
      let e ← parseBool a
      let k ← parseBool b
      let t ← parseBool c
      let s ← parseBool d
      return toString (ta_enter_blocked e k t s)
  | "rwa_market_hours_blocks_enter", [a, b, c] => do
      let enabled ← parseBool a
      let isRwa ← parseBool b
      let marketOpen ← parseBool c
      return toString (rwa_market_hours_blocks_enter enabled isRwa marketOpen)
  | "rwa_market_hours_exits", [a, b, c, d] => do
      let enabled ← parseBool a
      let isRwa ← parseBool b
      let marketOpen ← parseBool c
      let hasOpen ← parseBool d
      return toString (rwa_market_hours_exits enabled isRwa marketOpen hasOpen)
  | "exit_order", [a, b, c] => do
      let x ← parseBool a
      let y ← parseBool b
      let z ← parseBool c
      return toString (exit_order x y z)
  | "capital_exit", [a, b] => do
      let d ← parseBool a
      let c ← parseNat b
      return toString (capital_exit d c)
  | "loss_magnitude_fires", [a, b, c] => do
      let neg ← parseBool a
      let mag ← parseNat b
      let fl ← parseNat c
      return toString (loss_magnitude_fires neg mag fl)
  | "dust_exit_fires", [a, b, c] => do
      let on ← parseBool a
      let m ← parseNat b
      let f ← parseNat c
      return toString (dust_exit_fires on m f)
  | "halt_armed", [a, b, c] => do
      let neg ← parseBool a
      let mag ← parseNat b
      let thr ← parseNat c
      return toString (halt_armed neg mag thr)
  | "ta_known", [a, b, c, d] => do
      let w ← parseBool a
      let x ← parseBool b
      let y ← parseBool c
      let z ← parseBool d
      return toString (ta_known w x y z)
  | "ta_label", [a, b] => do
      let loss ← parseNat a
      let k ← parseBool b
      return toString (ta_label loss k)
  | "ta_nonnegative", [a, b] => do
      let k ← parseBool a
      let loss ← parseNat b
      return toString (ta_nonnegative k loss)
  | "ta_pnl_gate", [a, b] => do
      let known ← parseBool a
      let loss ← parseNat b
      return toString (ta_pnl_gate known loss)
  | "ta_vote", [a, b, c, d] => do
      let w ← parseBool a
      let x ← parseBool b
      let y ← parseBool c
      let z ← parseBool d
      return toString (ta_vote w x y z)
  | "evolve_tgt", [a, b, c, d] => do
      let cur ← parseNat a
      let up ← parseBool b
      let ln ← parseNat c
      let ld ← parseNat d
      return toString (evolve_tgt cur up ln ld)
  | "evolve_thr", [a, b, c, d, e, f, g, h] => do
      let cur ← parseNat a
      let up ← parseBool b
      let ln ← parseNat c
      let ld ← parseNat d
      let nn ← parseNat e
      let nd ← parseNat f
      let lo ← parseNat g
      let hi ← parseNat h
      return toString (evolve_thr cur up ln ld nn nd lo hi)
  | "maturity_gate_s", [a, b, c] => do
      let m ← parseNat a
      let fb ← parseNat b
      let nz ← parseBool c
      return toString (maturity_gate_s m fb nz)
  | "momentum_scaled", [a, b, c, d] => do
      let neg ← parseBool a
      let dr ← parseNat b
      let refN ← parseNat c
      let w ← parseNat d
      return toString (momentum_scaled neg dr refN w)
  | "normal_conf_milli", [a, b, c, d, e] => do
      let fee ← parseNat a
      let neg ← parseBool b
      let dr ← parseNat c
      let refN ← parseNat d
      let w ← parseNat e
      return toString (normal_conf_milli fee neg dr refN w)
  | "candidate_fee_leg", [a, b, c] => do
      let k ← parseBool a
      let r ← parseNat b
      let m ← parseNat c
      return toString (candidate_fee_leg k r m)
  | "candidate_gates", [a, b, c, d, e, e2, f, g, h, i] => do
      let fk ← parseBool a
      let rm ← parseNat b
      let mm ← parseNat c
      let vk ← parseBool d
      let am ← parseNat e
      let mam ← parseNat e2
      let bk ← parseBool f
      let bm ← parseNat g
      let tvl ← parseNat h
      let mtvl ← parseNat i
      return toString (candidate_gates fk rm mm vk am mam bk bm tvl mtvl)
  | "known_conf_vol_term", [a, b] => do
      let k ← parseBool a
      let m ← parseNat b
      return toString (known_conf_vol_term k m)
  | "known_conf_bin_term", [a, b] => do
      let k ← parseBool a
      let m ← parseNat b
      return toString (known_conf_bin_term k m)
  | "confidence_from_known", [a, b, c, d, e, f, g, h] => do
      let vk ← parseBool a
      let am ← parseNat b
      let bk ← parseBool c
      let bm ← parseNat d
      let neg ← parseBool e
      let dr ← parseNat f
      let refN ← parseNat g
      let bst ← parseNat h
      return toString (confidence_from_known vk am bk bm neg dr refN bst)
  | "lane_conf", [a, b, c, d, e] => do
      let meas ← parseBool a
      let r ← parseNat b
      let base ← parseNat c
      let slope ← parseNat d
      let cap ← parseNat e
      return toString (lane_conf meas r base slope cap)
  | "drawdown_below_peak", [a, b, c] => do
      let above ← parseBool a
      let hi ← parseNat b
      let eq ← parseNat c
      return toString (drawdown_below_peak above hi eq)
  | "next_breach_count", [a, b] => do
      let br ← parseBool a
      let prev ← parseNat b
      return toString (next_breach_count br prev)
  | "trailing_fires", [a, b, c, d, e] => do
      let launch ← parseBool a
      let dd ← parseNat b
      let thr ← parseNat c
      let br ← parseNat d
      let req ← parseNat e
      return toString (trailing_fires launch dd thr br req)
  | "ta_maturity_ge", [a, b, c, d, e, f] => do
      let cov ← parseBool a
      let acc ← parseNat b
      let rt ← parseNat c
      let age ← parseNat d
      let fb ← parseNat e
      let st ← parseNat f
      return toString (ta_maturity_ge cov acc rt age fb st)
  | "ta_maturity_h", [a, b, c, d, e, f] => do
      let on ← parseBool a
      let acc ← parseNat b
      let rt ← parseNat c
      let age ← parseNat d
      let fb ← parseNat e
      let st ← parseNat f
      return toString (ta_maturity_h on acc rt age fb st)
  | "expected_profit_blocks", [a, b, c, d] => do
      let meas ← parseBool a
      let gross ← parseNat b
      let cost ← parseNat c
      let mn ← parseNat d
      return toString (expected_profit_blocks meas gross cost mn)
  | "volume_auth_fires", [a, b, c] => do
      let meas ← parseBool a
      let auth ← parseNat b
      let thr ← parseNat c
      return toString (volume_auth_fires meas auth thr)
  | "volume_auth_fee_rate_ceiling_bps", [a, b, c] => do
      let hasCfg ← parseBool a
      let base ← parseNat b
      let dyn ← parseNat c
      return toString (volume_auth_fee_rate_ceiling_bps hasCfg base dyn)
  | "volume_auth_fee_rate_outlier", [a, b, c, d, e] => do
      let meas ← parseBool a
      let fee ← parseNat b
      let hasCfg ← parseBool c
      let base ← parseNat d
      let dyn ← parseNat e
      return toString (volume_auth_fee_rate_outlier meas fee hasCfg base dyn)
  -- Auto-learning dev-blocklist (confirmed rug) kernels.
  | "dev_blocklist_quarantines", [a, b, c, d, e] => do
      let enabled ← parseBool a
      let confirmedRug ← parseBool b
      let deployerKnown ← parseBool c
      let manuallyAllowlisted ← parseBool d
      let isMajorOrSystem ← parseBool e
      return
        toString
          (dev_blocklist_quarantines enabled confirmedRug deployerKnown manuallyAllowlisted
            isMajorOrSystem)
  | "dev_blocklist_new_expiry", [a, b, c, d, e, f, g, h] => do
      let enabled ← parseBool a
      let confirmedRug ← parseBool b
      let deployerKnown ← parseBool c
      let manuallyAllowlisted ← parseBool d
      let isMajorOrSystem ← parseBool e
      let nowMs ← parseNat f
      let ttlMs ← parseNat g
      let existing ← parseNat h
      return
        toString
          (dev_blocklist_new_expiry enabled confirmedRug deployerKnown manuallyAllowlisted
            isMajorOrSystem nowMs ttlMs existing)
  | "fee_decay_peak", [a, b, c] => do
      let prev ← parseNat a
      let cur ← parseNat b
      let measured ← parseBool c
      return toString (fee_decay_peak prev cur measured)
  | "fee_decay_fires", [a, b, c, d, e, f, g, h, i, j] => do
      let enabled ← parseBool a
      let normalLane ← parseBool b
      let measured ← parseBool c
      let holdBias ← parseBool d
      let inRangeNonUnderwater ← parseBool e
      let ageMs ← parseNat f
      let minAgeMs ← parseNat g
      let peakCents ← parseNat h
      let currentCents ← parseNat i
      let decayBps ← parseNat j
      return
        toString
          (fee_decay_fires enabled normalLane measured holdBias inRangeNonUnderwater ageMs
            minAgeMs peakCents currentCents decayBps)
  | "trailing_tp_armed", [a, b, c, d] => do
      let deposited ← parseNat a
      let current ← parseNat b
      let peak ← parseNat c
      let activation ← parseNat d
      return toString (trailing_tp_armed deposited current peak activation)
  | "trailing_tp_fires", [a, b, c, d, e, f, g, h] => do
      let basisUsable ← parseBool a
      let minNetKnown ← parseBool b
      let deposited ← parseNat c
      let current ← parseNat d
      let peak ← parseNat e
      let activation ← parseNat f
      let drop ← parseNat g
      let minNet ← parseNat h
      return
        toString
          (trailing_tp_fires basisUsable minNetKnown deposited current peak activation drop
            minNet)
  | "max_position_age_breached", [a, b, c] => do
      let isLaunch ← parseBool a
      let age ← parseNat b
      let maxAge ← parseNat c
      return toString (max_position_age_breached isLaunch age maxAge)
  | "fee_starved", [a, b, c, d, e] => do
      let age ← parseNat a
      let fees ← parseNat b
      let rewards ← parseNat c
      let starveAge ← parseNat d
      let starveFees ← parseNat e
      return toString (fee_starved age fees rewards starveAge starveFees)
  | "single_sided_oor_above_shape", [a, b, c, d] => do
      let enabled ← parseBool a
      let isY ← parseBool b
      let active ← parseSigned c
      let upper ← parseSigned d
      return toString (single_sided_oor_above_shape enabled isY active upper)
  | "single_sided_oor_above_exit", [a, b, c, d, e, f, g, h] => do
      let enabled ← parseBool a
      let isY ← parseBool b
      let sinceKnown ← parseBool c
      let active ← parseSigned d
      let upper ← parseSigned e
      let since ← parseNat f
      let now ← parseNat g
      let grace ← parseNat h
      return
        toString
          (single_sided_oor_above_exit enabled isY sinceKnown active upper since now grace)
  | "utc_session_window_contains", [a, b, c] => do
      let now ← parseNat a
      let startHour ← parseNat b
      let endHour ← parseNat c
      return toString (utc_session_window_contains now startHour endHour)
  | "launch_stale_no_fee_fires", [a, b, c, d, e, f, g] => do
      let outOfRange ← parseBool a
      let feesFresh ← parseBool b
      let feesKnown ← parseBool c
      let oorMs ← parseNat d
      let nowMs ← parseNat e
      let staleExitMinutes ← parseNat f
      let feeCents ← parseNat g
      return
        toString
          (launch_stale_no_fee_fires outOfRange feesFresh feesKnown oorMs nowMs
            staleExitMinutes feeCents)
  | "launch_exit_reason", [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q] => do
      let peakFeesKnown ← parseBool a
      let currentFeesKnown ← parseBool b
      let drawdownPeakKnown ← parseBool c
      let feeIlExitFires ← parseBool d
      let staleOutOfRange ← parseBool e
      let staleFeesFresh ← parseBool f
      let nowMs ← parseNat g
      let createdAtMs ← parseNat h
      let timeboxMs ← parseNat i
      let peakFeesCents ← parseNat j
      let currentFeesCents ← parseNat k
      let volumeDecayBps ← parseNat l
      let peakValueCents ← parseNat m
      let currentValueCents ← parseNat n
      let drawdownBps ← parseNat o
      let staleOorSinceMs ← parseNat p
      let staleExitMinutes ← parseNat q
      return
        toString
          (launch_exit_reason peakFeesKnown currentFeesKnown drawdownPeakKnown
            feeIlExitFires staleOutOfRange staleFeesFresh nowMs createdAtMs timeboxMs
            peakFeesCents currentFeesCents volumeDecayBps peakValueCents currentValueCents
            drawdownBps staleOorSinceMs staleExitMinutes)
  | "pool_score_penalty_bps", [a, b, c, d, e, f, g, h, i, j, k] => do
      let depthKnown ← parseBool a
      let depth ← parseNat b
      let turn ← parseNat c
      let fee ← parseNat d
      let ceil ← parseNat e
      let meas ← parseBool f
      let ageKnown ← parseBool g
      let ageH ← parseNat h
      let snaps ← parseBool i
      let validSnaps ← parseNat j
      let vol ← parseNat k
      return toString (pool_score_penalty_bps depthKnown depth turn fee ceil meas ageKnown ageH snaps validSnaps vol)
  | "pool_score_final", [a, b] => do
      let weighted ← parseNat a
      let penalty ← parseNat b
      return toString (pool_score_final weighted penalty)
  -- AX-O: runner admission + risk halt/count/allocation gates.
  | "signed_ge", [a, b, c, d] => do
      let an ← parseBool a
      let am ← parseNat b
      let bn ← parseBool c
      let bm ← parseNat d
      return toString (signed_ge an am bn bm)
  | "net_bleed_in_range", [a, b, c] => do
      let active ← parseSigned a
      let lower ← parseSigned b
      let upper ← parseSigned c
      return toString (net_bleed_in_range active lower upper)
  | "net_bleed_signed_negative", [a, b, c] => do
      let gross ← parseNat a
      let harvest ← parseNat b
      let churn ← parseNat c
      return toString (net_bleed_signed_negative gross harvest churn)
  | "net_bleed_fires", [a, b, c, d, e, f, g] => do
      let candidate ← parseBool a
      let measured ← parseBool b
      let inRange ← parseBool c
      let obsOk ← parseBool d
      let tirPos ← parseBool e
      let inputsKnown ← parseBool f
      let signedNeg ← parseBool g
      return
        toString
          (net_bleed_fires candidate measured inRange obsOk tirPos inputsKnown signedNeg)
  | "falling_knife_blocks", [a, b, c, d, e, f] => do
      let driftKnown ← parseBool a
      let hasNonMajor ← parseBool b
      let changeKnown ← parseBool c
      let changeNeg ← parseBool d
      let changeMag ← parseNat e
      let floorMag ← parseNat f
      return toString
        (falling_knife_blocks driftKnown hasNonMajor changeKnown changeNeg changeMag floorMag)
  | "runner_admitted", [a, b, c, d, e, f, g, h, i, j, k] => do
      let en ← parseBool a
      let adm ← parseBool b
      let dm ← parseBool c
      let apr ← parseNat d
      let fl ← parseNat e
      let dk ← parseBool f
      let dn ← parseBool g
      let dmag ← parseNat h
      let fn ← parseBool i
      let fmag ← parseNat j
      let knife ← parseBool k
      return toString (runner_admitted en adm dm apr fl dk dn dmag fn fmag knife)
  | "halt_blocks_enter", [a, b] => do
      let ie ← parseBool a
      let ha ← parseBool b
      return toString (halt_blocks_enter ie ha)
  | "pool_count_blocks_enter", [a, b, c, d] => do
      let ie ← parseBool a
      let pp ← parseBool b
      let oip ← parseNat c
      let mx ← parseNat d
      return toString (pool_count_blocks_enter ie pp oip mx)
  | "alloc_headroom_c", [a, b] => do
      let cap ← parseNat a
      let exp ← parseNat b
      return toString (alloc_headroom_c cap exp)
  | "alloc_approved_c", [a, b, c, d, e, f, g, h] => do
      let pc ← parseNat a
      let mp ← parseNat b
      let to ← parseNat c
      let mo ← parseNat d
      let fin ← parseBool e
      let prop ← parseNat f
      let cap ← parseNat g
      let exp ← parseNat h
      return toString (alloc_approved_c pc mp to mo fin prop cap exp)
  | "alloc_adjusted_c", [a, b, c, d, e, f, g, h] => do
      let pc ← parseNat a
      let mp ← parseNat b
      let to ← parseNat c
      let mo ← parseNat d
      let fin ← parseBool e
      let prop ← parseNat f
      let cap ← parseNat g
      let exp ← parseNat h
      return toString (alloc_adjusted_c pc mp to mo fin prop cap exp)
  -- AX-P: risk gate 6 position-size verdict.
  | "size_gate_c", [a, b, c, d, e, f] => do
      let ap ← parseBool a
      let fin ← parseBool b
      let sz ← parseNat c
      let fl ← parseNat d
      let cap ← parseNat e
      let exp ← parseNat f
      return toString (size_gate_c ap fin sz fl cap exp)
  | "size_gate_adjusted_c", [a, b, c, d, e, f] => do
      let ap ← parseBool a
      let fin ← parseBool b
      let sz ← parseNat c
      let fl ← parseNat d
      let cap ← parseNat e
      let exp ← parseNat f
      return toString (size_gate_adjusted_c ap fin sz fl cap exp)
  -- AX-X: winner/dip scale-in triggers + consecutive-loss breaker.
  | "winner_scale_fires", [a, b, c, d, e, f, g, h, i] => do
      let eq ← parseBool a
      let ak ← parseBool b
      let ck ← parseBool c
      let s ← parseNat d
      let ms ← parseNat e
      let anc ← parseNat f
      let cur ← parseNat g
      let num ← parseNat h
      let den ← parseNat i
      return toString (winner_scale_fires eq ak ck s ms anc cur num den)
  | "dip_scale_fires", [a, b, c, d, e, f, g, h] => do
      let ak ← parseBool a
      let ck ← parseBool b
      let s ← parseNat c
      let ms ← parseNat d
      let anc ← parseNat e
      let cur ← parseNat f
      let num ← parseNat g
      let den ← parseNat h
      return toString (dip_scale_fires ak ck s ms anc cur num den)
  | "runner_provenance", [a, b, c] => do
      let modeEnabled ← parseBool a
      let isLaunch ← parseBool b
      let managed ← parseBool c
      return toString (runner_provenance modeEnabled isLaunch managed)
  | "scale_in_band_side_c", [a, b, c] => do
      let lower ← parseSigned a
      let upper ← parseSigned b
      let active ← parseSigned c
      return toString (scale_in_band_side_c lower upper active)
  -- Below-market entry-band margin contract (entry-range-guard.ts).
  | "min_dip_offset_bins", [a] => do
      let halfWidth ← parseNat a
      return toString (min_dip_offset_bins halfWidth)
  | "fits_below_market_band", [a, b] => do
      let dipOffset ← parseSigned a
      let halfWidth ← parseNat b
      return toString (fits_below_market_band dipOffset halfWidth)
  | "guard_accepts_below_market_band", [a, b] => do
      let dipOffset ← parseSigned a
      let halfWidth ← parseNat b
      return toString (guard_accepts_below_market_band dipOffset halfWidth)
  | "clamp_dip_offset_to_guard", [a, b] => do
      let rawOffset ← parseSigned a
      let halfWidth ← parseNat b
      return toString (clamp_dip_offset_to_guard rawOffset halfWidth)
  -- P0-1: funded single-sided entry bounds + OOR-side classification (entry-range-guard.ts).
  | "funded_lower_bin", [a, b, c, d] => do
      let mode ← parseNat a
      let forced ← parseBool b
      let lower ← parseSigned c
      let active ← parseSigned d
      return toString (funded_lower_bin mode forced lower active)
  | "funded_upper_bin", [a, b, c, d] => do
      let mode ← parseNat a
      let forced ← parseBool b
      let upper ← parseSigned c
      let active ← parseSigned d
      return toString (funded_upper_bin mode forced upper active)
  | "funded_bounds_valid", [a, b, c, d, e] => do
      let mode ← parseNat a
      let forced ← parseBool b
      let lower ← parseSigned c
      let upper ← parseSigned d
      let active ← parseSigned e
      return toString (funded_bounds_valid mode forced lower upper active)
  | "classify_oor_side", [a, b, c] => do
      let lower ← parseSigned a
      let upper ← parseSigned b
      let active ← parseSigned c
      return toString (classify_oor_side lower upper active)
  -- Settlement prefix-probe budget (settlement-execution.ts).
  | "settlement_probe_quote_budget", [] => some (toString settlement_probe_quote_budget)
  -- Cooldown merge reason choice (cooldown.ts mergePoolCooldown).
  | "cooldown_merge_keeps_existing_reason", [a, b] => do
      let existing ← parseNat a
      let candidate ← parseNat b
      return toString (cooldown_merge_keeps_existing_reason existing candidate)
  | "scale_in_topup_x_c", [a, b] => do
      let side ← parseNat a
      let top ← parseNat b
      return toString (scale_in_topup_x_c side top)
  | "scale_in_topup_y_c", [a, b] => do
      let side ← parseNat a
      let top ← parseNat b
      return toString (scale_in_topup_y_c side top)
  | "consec_streak", args => do
      let obs ← parseNatList args
      return toString (consec_streak obs)
  | "consec_trip", m :: rest => do
      let mx ← parseNat m
      let obs ← parseNatList rest
      return toString (consec_trip mx obs)
  -- Realized-PnL family (all-Nat).
  | "realized_gain_c", [a, b, c, d, e] => do
      let g ← parseNat a
      let o ← parseNat b
      let pf ← parseNat c
      let rw ← parseNat d
      let dep ← parseNat e
      return toString (realized_gain_c g o pf rw dep)
  | "realized_loss_c", [a, b, c, d, e] => do
      let g ← parseNat a
      let o ← parseNat b
      let pf ← parseNat c
      let rw ← parseNat d
      let dep ← parseNat e
      return toString (realized_loss_c g o pf rw dep)
  | "realized_net_gain_c", [a, b, c, d, e, f] => do
      let g ← parseNat a
      let o ← parseNat b
      let cc ← parseNat c
      let pf ← parseNat d
      let rw ← parseNat e
      let dep ← parseNat f
      return toString (realized_net_gain_c g o cc pf rw dep)
  | "realized_net_loss_c", [a, b, c, d, e, f] => do
      let g ← parseNat a
      let o ← parseNat b
      let cc ← parseNat c
      let pf ← parseNat d
      let rw ← parseNat e
      let dep ← parseNat f
      return toString (realized_net_loss_c g o cc pf rw dep)
  | "booked_realized", [a, b, c, d, e] => do
      let overheadKnown ← parseBool a
      let grossGeOverhead ← parseBool b
      let legsPriced ← parseBool c
      let gain ← parseNat d
      let loss ← parseNat e
      let result := booked_realized overheadKnown grossGeOverhead legsPriced gain loss
      return toString result.1 ++ ":" ++ toString result.2
  | "ta_income_c", [a, b, c, d, e] => do
      let m ← parseNat a
      let fee ← parseNat b
      let r ← parseNat c
      let pf ← parseNat d
      let pr ← parseNat e
      return toString (ta_income_c m fee r pf pr)
  | "ta_outgo_c", [a, b, c] => do
      let d ← parseNat a
      let r ← parseNat b
      let c ← parseNat c
      return toString (ta_outgo_c d r c)
  | "ta_gain_c", [a, b, c, d, e, f, g, h] => do
      let m ← parseNat a
      let fee ← parseNat b
      let r ← parseNat c
      let pf ← parseNat d
      let pr ← parseNat e
      let dep ← parseNat f
      let reb ← parseNat g
      let cl ← parseNat h
      return toString (ta_gain_c m fee r pf pr dep reb cl)
  | "ta_loss_c", [a, b, c, d, e, f, g, h] => do
      let m ← parseNat a
      let fee ← parseNat b
      let r ← parseNat c
      let pf ← parseNat d
      let pr ← parseNat e
      let dep ← parseNat f
      let reb ← parseNat g
      let cl ← parseNat h
      return toString (ta_loss_c m fee r pf pr dep reb cl)
  -- HawkFi borrowings kernels: crystallization debit, launch equity TP,
  -- directional rebalance gate, reshape trigger.
  | "adjustedRebalanceBenefitCents", [a, b, c] => do
      let net ← parseNat a
      let factorBps ← parseNat b
      let crystallized ← parseNat c
      return toString (adjustedRebalanceBenefitCents net factorBps crystallized)
  | "rebalanceBenefitOk", [a, b, c, d] => do
      let net ← parseNat a
      let factorBps ← parseNat b
      let crystallized ← parseNat c
      let minBenefit ← parseNat d
      return toString (rebalanceBenefitOk net factorBps crystallized minBenefit)
  | "rebalanceForceOk", [a, b] => do
      let netBenefit ← parseNat a
      let forceEligible ← parseBool b
      return toString (rebalanceForceOk netBenefit forceEligible)
  | "launchTpTriggered", [a, b, c] => do
      let proceeds ← parseNat a
      let basis ← parseNat b
      let thresholdBps ← parseNat c
      return toString (launchTpTriggered proceeds basis thresholdBps)
  | "rebalanceDirectionOk", [a, b] => do
      let dir ← parseNat a
      let delta ← parseSigned b
      return toString (rebalanceDirectionOk dir delta)
  | "solDailyDrawdownBreached", [a, b, c, d, e] => do
      let baseline ← parseNat a
      let current ← parseNat b
      let thresholdBps ← parseNat c
      let enabled ← parseBool d
      let known ← parseBool e
      return toString (solDailyDrawdownBreached baseline current thresholdBps enabled known)
  | "reshapeDue", [a, b, c] => do
      let driftBins ← parseNat a
      let triggerBins ← parseNat b
      let inRange ← parseBool c
      return toString (reshapeDue driftBins triggerBins inRange)
  -- Raydium paper-only CLMM lane.
  | "raydium_paper_runs", [a, b] => do
      let en ← parseBool a
      let paper ← parseBool b
      return toString (raydium_paper_runs en paper)
  | "raydium_candidate_admitted", [a, b, c, d, e, f, g, h, i, j, k, l, m] => do
      let clmm ← parseBool a
      let pricePos ← parseBool b
      let tickPos ← parseBool c
      let feeRatePos ← parseBool d
      let volumePos ← parseBool e
      let feeAprKnown ← parseBool f
      let ageKnown ← parseBool g
      let tvl ← parseNat h
      let feeApr ← parseNat i
      let age ← parseNat j
      let tvlFloor ← parseNat k
      let feeAprFloor ← parseNat l
      let ageFloor ← parseNat m
      return toString
        (raydium_candidate_admitted clmm pricePos tickPos feeRatePos volumePos feeAprKnown
          ageKnown tvl feeApr age tvlFloor feeAprFloor ageFloor)
  | "raydium_exit_reason", [a, b, c, d] => do
      let closed ← parseBool a
      let slHit ← parseBool b
      let tpHit ← parseBool c
      let timeHit ← parseBool d
      return toString (raydium_exit_reason closed slHit tpHit timeHit)
  | "raydium_exit_c", [a, b, c, d, e, f, g] => do
      let closed ← parseBool a
      let equity ← parseNat b
      let deposited ← parseNat c
      let stopBps ← parseNat d
      let tpBps ← parseNat e
      let ageMs ← parseNat f
      let maxHoldMs ← parseNat g
      return toString (raydium_exit_c closed equity deposited stopBps tpBps ageMs maxHoldMs)
  | "raydium_close_costs_c", [a, b, c, d, e, f, g] => do
      let size ← parseNat a
      let fees ← parseNat b
      let ageHundredths ← parseNat c
      let harvest ← parseNat d
      let swapBps ← parseNat e
      let conversionBps ← parseNat f
      let txMilli ← parseNat g
      return toString
        (raydium_close_costs_c size fees ageHundredths harvest swapBps conversionBps txMilli)
  | "raydium_realized_gain_c", [a, b, c, d] => do
      let value ← parseNat a
      let fees ← parseNat b
      let close ← parseNat c
      let deposit ← parseNat d
      return toString (raydium_realized_gain_c value fees close deposit)
  | "raydium_realized_loss_c", [a, b, c, d] => do
      let value ← parseNat a
      let fees ← parseNat b
      let close ← parseNat c
      let deposit ← parseNat d
      return toString (raydium_realized_loss_c value fees close deposit)
  -- Orca paper-only Whirlpool lane.
  | "orca_paper_runs", [a, b] => do
      let en ← parseBool a
      let paper ← parseBool b
      return toString (orca_paper_runs en paper)
  | "orca_candidate_admitted", [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o, p, q] => do
      let whirlpool ← parseBool a
      let pricePos ← parseBool b
      let tickPos ← parseBool c
      let tickKnown ← parseBool d
      let feeRatePos ← parseBool e
      let decimalsKnown ← parseBool f
      let liqPos ← parseBool g
      let safe ← parseBool h
      let volumePos ← parseBool i
      let feeAprKnown ← parseBool j
      let ageKnown ← parseBool k
      let tvl ← parseNat l
      let feeApr ← parseNat m
      let age ← parseNat n
      let tvlFloor ← parseNat o
      let feeAprFloor ← parseNat p
      let ageFloor ← parseNat q
      return toString
        (orca_candidate_admitted whirlpool pricePos tickPos tickKnown feeRatePos decimalsKnown
          liqPos safe volumePos feeAprKnown ageKnown tvl feeApr age tvlFloor feeAprFloor ageFloor)
  | "orca_exit_reason", [a, b, c, d] => do
      let closed ← parseBool a
      let slHit ← parseBool b
      let tpHit ← parseBool c
      let timeHit ← parseBool d
      return toString (orca_exit_reason closed slHit tpHit timeHit)
  | "orca_exit_c", [a, b, c, d, e, f, g] => do
      let closed ← parseBool a
      let equity ← parseNat b
      let deposited ← parseNat c
      let stopBps ← parseNat d
      let tpBps ← parseNat e
      let ageMs ← parseNat f
      let maxHoldMs ← parseNat g
      return toString (orca_exit_c closed equity deposited stopBps tpBps ageMs maxHoldMs)
  | "orca_close_costs_c", [a, b, c, d, e, f, g] => do
      let size ← parseNat a
      let fees ← parseNat b
      let ageHundredths ← parseNat c
      let harvest ← parseNat d
      let swapBps ← parseNat e
      let conversionBps ← parseNat f
      let txMilli ← parseNat g
      return toString
        (orca_close_costs_c size fees ageHundredths harvest swapBps conversionBps txMilli)
  | "orca_realized_gain_c", [a, b, c, d] => do
      let value ← parseNat a
      let fees ← parseNat b
      let close ← parseNat c
      let deposit ← parseNat d
      return toString (orca_realized_gain_c value fees close deposit)
  | "orca_realized_loss_c", [a, b, c, d] => do
      let value ← parseNat a
      let fees ← parseNat b
      let close ← parseNat c
      let deposit ← parseNat d
      return toString (orca_realized_loss_c value fees close deposit)
  -- Raydium CLMM live-execution seam (gate + close sequencing).
  | "raydium_live_runs", [a, b, c, d] => do
      let enabled ← parseBool a
      let paper ← parseBool b
      let wallet ← parseBool c
      let port ← parseBool d
      return toString (raydium_live_runs enabled paper wallet port)
  | "raydium_close_after_decrease", [a, b] => do
      let decreased ← parseBool a
      let closed ← parseBool b
      return toString (raydium_close_after_decrease decreased closed)
  -- Paper-only SOL deep-bid research lane.
  | "sol_bid_research_active", [a, b] => do
      let enabled ← parseBool a
      let paper ← parseBool b
      return toString (sol_bid_research_active enabled paper)
  | "sol_bid_width_ok", [a, b] => do
      let required ← parseNat a
      let maxWidth ← parseNat b
      return toString (sol_bid_width_ok required maxWidth)
  | "sol_bid_entry_admitted", [a, b] => do
      let researchActive ← parseBool a
      let bandOk ← parseBool b
      return toString (sol_bid_entry_admitted researchActive bandOk)
  | "sol_bid_fill_evidence", [a, b, c] => do
      let inBand ← parseBool a
      let fees ← parseBool b
      let observed ← parseBool c
      return toString (sol_bid_fill_evidence inBand fees observed)
  | "sol_bid_close_cost_c", [a, b, c, d, e, f, g, h] => do
      let size ← parseNat a
      let xLeg ← parseNat b
      let fees ← parseNat c
      let ageHundredths ← parseNat d
      let harvest ← parseNat e
      let exitSwapBps ← parseNat f
      let conversionBps ← parseNat g
      let txMilli ← parseNat h
      return toString
        (sol_bid_close_cost_c size xLeg fees ageHundredths harvest exitSwapBps conversionBps
          txMilli)
  -- Support-anchored asymmetric range lane (paper-first).
  | "support_range_active", [a, b] => do
      let enabled ← parseBool a
      let paper ← parseBool b
      return toString (support_range_active enabled paper)
  | "support_range_widen", [a, b, c, d] => do
      let enabled ← parseBool a
      let known ← parseBool b
      let peak ← parseBool c
      let far ← parseBool d
      return toString (support_range_widen enabled known peak far)
  | "support_range_exit", [a, b, c, d] => do
      let enabled ← parseBool a
      let metaKnown ← parseBool b
      let invalidated ← parseBool c
      let timeboxed ← parseBool d
      return toString (support_range_exit enabled metaKnown invalidated timeboxed)
  | "support_range_width_ok", [a, b, c] => do
      let lower ← parseNat a
      let upper ← parseNat b
      let maxWidth ← parseNat c
      return toString (support_range_width_ok lower upper maxWidth)
  -- Dynamic entry-ticket bounds + percentage ceiling.
  | "dynamic_min_ticket_cents", [a, b, c] => do
      let staticMin ← parseNat a
      let equity ← parseNat b
      let pctBps ← parseNat c
      return toString (dynamic_min_ticket_cents staticMin equity pctBps)
  | "dynamic_max_ticket_cents", [a, b, c] => do
      let staticMax ← parseNat a
      let equity ← parseNat b
      let pctBps ← parseNat c
      return toString (dynamic_max_ticket_cents staticMax equity pctBps)
  | "cap_entry_size_pct_c", [a, b, c] => do
      let size ← parseNat a
      let equity ← parseNat b
      let pctBps ← parseNat c
      return toString (cap_entry_size_pct_c size equity pctBps)
  | "active_depth_cap_cents", [a, b, c] => do
      let raw ← parseNat a
      let depth ← parseNat b
      let capBps ← parseNat c
      return toString (active_depth_cap_cents raw depth capBps)
  -- Supervised proposal hold, entry range compatibility, halt override, metric gates.
  | "supervisedHold", [a, b, c] => do
      let mode ← parseProposalMode a
      let approved ← parseBool b
      let act ← parseAction c
      return toString (supervisedHold mode approved act)
  | "entryRangeCompatible", [a, b, c, d] => do
      let mode ← parseNat a
      let active ← parseSigned b
      let lower ← parseSigned c
      let upper ← parseSigned d
      return toString (entryRangeCompatible mode active lower upper)
  | "halt_armed_since", [a, b, c, d] => do
      let hasPost ← parseBool a
      let rollingNeg ← parseBool b
      let rollingMag ← parseNat c
      let thresholdMag ← parseNat d
      return toString (halt_armed_since hasPost rollingNeg rollingMag thresholdMag)
  | "enter_gate", [a, b] => do
      let known ← parseBool a
      let passes ← parseBool b
      return toString (enter_gate known passes)
  | "mark_exit_fires", [a, b] => do
      let known ← parseBool a
      let cond ← parseBool b
      return toString (mark_exit_fires known cond)
  -- Multi-venue capability / fee accounting / exit locks.
  | "venue_can_rebalance", [a, b] => do
      let ranged ← parseBool a
      let atomic ← parseBool b
      return toString (venue_can_rebalance ranged atomic)
  | "venue_can_select_range", [a] => do
      let ranged ← parseBool a
      return toString (venue_can_select_range ranged)
  | "venue_capability_known", [a, b] => do
      let known ← parseBool a
      let cap ← parseBool b
      return toString (venue_capability_known known cap)
  | "prior_fee_credit", [a, b, c] => do
      let embedded ← parseBool a
      let embeddedFees ← parseNat b
      let claimedFees ← parseNat c
      return toString (prior_fee_credit embedded embeddedFees claimedFees)
  | "venue_realized_gain_c", [a, b, c, d, e, f, g] => do
      let embedded ← parseBool a
      let gross ← parseNat b
      let overhead ← parseNat c
      let embeddedFees ← parseNat d
      let claimedFees ← parseNat e
      let rewards ← parseNat f
      let deposit ← parseNat g
      return toString
        (venue_realized_gain_c embedded gross overhead embeddedFees claimedFees rewards deposit)
  | "position_closable", [a, b] => do
      let blocked ← parseBool a
      let remaining ← parseBool b
      return toString (position_closable blocked remaining)
  | "booked_closed", [a, b] => do
      let blocked ← parseBool a
      let remaining ← parseBool b
      return toString (booked_closed blocked remaining)
  -- Weighted entry score unknown-fee exclusion.
  | "fee_score_term_milli", [a, b, c] => do
      let measured ← parseBool a
      let ratio ← parseNat b
      let weight ← parseNat c
      return toString (fee_score_term_milli measured ratio weight)
  | "weighted_entry_score_milli", [a, b, c, d] => do
      let measured ← parseBool a
      let ratio ← parseNat b
      let weight ← parseNat c
      let base ← parseNat d
      return toString (weighted_entry_score_milli measured ratio weight base)
  -- Settlement quote shortfall + dyadic chunk conservation.
  | "settlement_shortfall_bps", [a, b] => do
      let spot ← parseNat a
      let quoted ← parseNat b
      return toString (settlement_shortfall_bps spot quoted)
  | "settlement_shortfall_blocks", [a, b, c] => do
      let spot ← parseNat a
      let quoted ← parseNat b
      let maxBps ← parseNat c
      return toString (settlement_shortfall_blocks spot quoted maxBps)
  | "dyadic_chunk", [a, b] => do
      let amount ← parseNat a
      let divisor ← parseNat b
      return toString (dyadic_chunk amount divisor)
  | "dyadic_remainder", [a, b] => do
      let amount ← parseNat a
      let divisor ← parseNat b
      return toString (dyadic_remainder amount divisor)
  | "probe_chunk_usable", [a, b, c] => do
      let chunk ← parseNat a
      let amount ← parseNat b
      let previous ← parseNat c
      return toString (probe_chunk_usable chunk amount previous)
  -- Exit cooldown + OOR escalation counter.
  | "cooldown_low_yield_ms", [a, b, c, d, e, f, g] => do
      let enabled ← parseBool a
      let densityKnown ← parseBool b
      let density ← parseNat c
      let oorMs ← parseNat d
      let minMs ← parseNat e
      let high ← parseNat f
      let low ← parseNat g
      return toString (cooldown_low_yield_ms enabled densityKnown density oorMs minMs high low)
  | "cooldown_ms", [a, b, c, d, e, f, g, h, i, j, k] => do
      let isOor ← parseBool a
      let existing ← parseNat b
      let oorMs ← parseNat c
      let repeatMs ← parseNat d
      let maxExits ← parseNat e
      let feeEnabled ← parseBool f
      let densityKnown ← parseBool g
      let density ← parseNat h
      let minMs ← parseNat i
      let high ← parseNat j
      let low ← parseNat k
      return toString
        (cooldown_ms isOor existing oorMs repeatMs maxExits feeEnabled densityKnown density
          minMs high low)
  | "next_oor_exit_count", [a, b] => do
      let isOor ← parseBool a
      let existing ← parseNat b
      return toString (next_oor_exit_count isOor existing)
  | "cooldown_merge_until", args => runN2 cooldown_merge_until args
  | "cooldown_merge_oor_count", args => runN2 cooldown_merge_oor_count args
  | "cooldown_min_reentry_floor", args => runN2 cooldown_min_reentry_floor args
  | "cooldown_win_reentry_ms", [a, b, c] => do
      let eligible ← parseBool a
      let winMs ← parseNat b
      let minMs ← parseNat c
      return toString (cooldown_win_reentry_ms eligible winMs minMs)
  -- Shadow hedge (#493) kernels.
  | "hedged_net_pnl_c", [a, b, c, d, e] => do
      let lp ← parseOptSigned a
      let hr ← parseOptSigned b
      let hu ← parseOptSigned c
      let fn ← parseOptSigned d
      let hc ← parseOptSigned e
      return renderOptSigned (hedged_net_pnl_c lp hr hu fn hc)
  | "hedge_shadow_active", [a, b] => do
      let enabled ← parseBool a
      let paper ← parseBool b
      return toString (hedge_shadow_active enabled paper)
  | "target_short_qty_no_overhedge", [a, b] => do
      let qty ← parseNat a
      let ratioBps ← parseNat b
      return toString (target_short_qty_no_overhedge qty ratioBps)
  | "hedge_drift_exceeds", [a, b, c] => do
      let current ← parseNat a
      let target ← parseNat b
      let bandBps ← parseNat c
      return toString (hedge_drift_exceeds current target bandBps)
  | "hedge_trade_cost_c", [a, b, c] => do
      let notional ← parseNat a
      let feeBps ← parseNat b
      let slipBps ← parseNat c
      return toString (hedge_trade_cost_c notional feeBps slipBps)
  | "hedge_rebalance_trigger", [a, b, c, d, e] => do
      let current ← parseNat a
      let target ← parseNat b
      let markC ← parseNat c
      let bandBps ← parseNat d
      let minNotional ← parseNat e
      return toString (hedge_rebalance_trigger current target markC bandBps minNotional)
  | "hedge_rebalance_cost_and_trigger", [a, b, c, d, e, f, g] => do
      let current ← parseNat a
      let target ← parseNat b
      let markC ← parseNat c
      let bandBps ← parseNat d
      let feeBps ← parseNat e
      let slipBps ← parseNat f
      let minNotional ← parseNat g
      let result :=
        hedge_rebalance_cost_and_trigger current target markC bandBps feeBps slipBps
          minNotional
      return toString result.1 ++ ":" ++ toString result.2
  -- #490/#491 merged invariants.
  | "ta_pnl_gate_min", [a, b, c, d] => do
      let known ← parseBool a
      let netNeg ← parseBool b
      let netMag ← parseNat c
      let minBuffer ← parseNat d
      return toString (ta_pnl_gate_min known netNeg netMag minBuffer)
  | "stable_daily_fees", [tvl, a, b, c, d, e, f] => do
      let tvlC ← parseNat tvl
      let w30 ← parseOptNat a
      let w1 ← parseOptNat b
      let w2 ← parseOptNat c
      let w4 ← parseOptNat d
      let w12 ← parseOptNat e
      let w24 ← parseOptNat f
      return renderOptNat (stable_daily_fees tvlC w30 w1 w2 w4 w12 w24)
  | "scale_entry_legs", [a, b, c] => do
      let xC ← parseNat a
      let yC ← parseNat b
      let anchorC ← parseNat c
      return renderOptPair (scale_entry_legs xC yC anchorC)
  | "hot_window_depth_band_empty", [a, b, c, d, e, f] => do
      let guardsOk ← parseBool a
      let maxPresent ← parseBool b
      let entryC ← parseSigned c
      let minTvlC ← parseSigned d
      let maxTvlC ← parseSigned e
      let shareBps ← parseNat f
      return toString
        (hot_window_depth_band_empty guardsOk maxPresent entryC minTvlC maxTvlC shareBps)
  | "needs_hot_window_stats_refresh", [a, b, c, d] => do
      let observedKnown ← parseBool a
      let observedAt ← parseNat b
      let now ← parseNat c
      let maxAge ← parseNat d
      return toString (needs_hot_window_stats_refresh observedKnown observedAt now maxAge)
  | "resolve_universe_page_size", [a, b, c, d] => do
      let active ← parseNat a
      let configuredPositive ← parseBool b
      let configuredFloor ← parseNat c
      let expectedRequests ← parseNat d
      return toString
        (resolve_universe_page_size active configuredPositive configuredFloor expectedRequests)
  -- Wave 3/4 merged invariants (#504/#506/#509/#511/#514).
  | "time_in_range_bps", [a, b] => do
      let age ← parseNat a
      let oor ← parseNat b
      return renderOptNat (time_in_range_bps age oor)
  | "max_single_position_width_bins", [] => some (toString max_single_position_width_bins)
  | "max_single_position_half_width", [] => some (toString max_single_position_half_width)
  | "range_half_cap", args => runN1 range_half_cap args
  | "range_multiplier_milli", args => runN2 range_multiplier_milli args
  | "range_scaled_half", args => runN2 range_scaled_half args
  | "range_half_width_bins", [a, b, c, d, e] => do
      let base ← parseNat a
      let stddev ← parseNat b
      let ref ← parseNat c
      let maxFull ← parseNat d
      let coverage ← parseNat e
      return toString (range_half_width_bins base stddev ref maxFull coverage)
  | "range_total_width_bins", args => runN1 range_total_width_bins args
  | "slots_to_fill", [a, b, c] => do
      let spendable ← parseNat a
      let remaining ← parseNat b
      let ticket ← parseNat c
      return toString (slots_to_fill spendable remaining ticket)
  | "slot_aware_size_c", [a, b, c, d, e, f] => do
      let wallet ← parseNat a
      let gas ← parseNat b
      let slots ← parseNat c
      let ticket ← parseNat d
      let cap ← parseNat e
      let maxEntry ← parseNat f
      return toString (slot_aware_size_c wallet gas slots ticket cap maxEntry)
  | "priority_fee_micro_lamports", [a, b, c] => do
      let cu ← parseNat a
      let maxFee ← parseNat b
      let requested ← parseNat c
      return toString (priority_fee_micro_lamports cu maxFee requested)
  | "priority_fee_lamports", args => runN2 priority_fee_lamports args
  | "compound_headroom_c", [a, b, c, d] => do
      let ok ← parseBool a
      let portfolio ← parseNat b
      let pct ← parseNat c
      let exposure ← parseNat d
      return toString (compound_headroom_c ok portfolio pct exposure)
  | "compound_target_c", args => runN2 compound_target_c args
  | "liquid_fee_cash_c", args => runN2 liquid_fee_cash_c args
  | "decompose_net_c", [a, b, c, d] => do
      let gross ← parseSigned a
      let il ← parseSigned b
      let slippage ← parseSigned c
      let gas ← parseSigned d
      return toString (decompose_net_c gross il slippage gas)
  | "rebalance_new_size_c", args => runN2 rebalance_new_size_c args
  | "rebalance_mark_delta_c", [a, b] => do
      let size ← parseNat a
      let lp ← parseNat b
      return toString (rebalance_mark_delta_c size lp)
  | "rebalance_equity_delta_c", [a, b, c] => do
      let size ← parseNat a
      let lp ← parseNat b
      let cost ← parseNat c
      return toString (rebalance_equity_delta_c size lp cost)
  | "rebalance_post_equity_c", [a, b, c, d] => do
      let pre ← parseSigned a
      let size ← parseNat b
      let lp ← parseNat c
      let cost ← parseNat d
      return toString (rebalance_post_equity_c pre size lp cost)
  | "token2022_entry_rejects", [a, b, c] => do
      let kind ← parseNat a
      let configUnsafe ← parseBool b
      let allow ← parseBool c
      return toString (token2022_entry_rejects kind configUnsafe allow)
  | "token2022_tlv_rejects", allowArg :: rest => do
      let allow ← parseBool allowArg
      let entries ← parseNatPairList rest
      return toString (token2022_tlv_rejects entries allow)
  | "token2022_screen_safe", decodableArg :: allowArg :: rest => do
      let decodable ← parseBool decodableArg
      let allow ← parseBool allowArg
      let entries ← parseNatPairList rest
      return toString (token2022_screen_safe decodable entries allow)
  -- DLMM Pro paper-only scheduled-fee lane.
  | "dlmm_pro_paper_runs", [a, b] => do
      let en ← parseBool a
      let paper ← parseBool b
      return toString (dlmm_pro_paper_runs en paper)
  | "dlmm_pro_activation_ready", [a, b, c] => do
      let known ← parseBool a
      let now ← parseNat b
      let activation ← parseNat c
      return toString (dlmm_pro_activation_ready known now activation)
  | "dlmm_pro_breaker_clear", [a, b, c, d] => do
      let trippedKnown ← parseBool a
      let tripped ← parseBool b
      let actionsKnown ← parseBool c
      let actionsDisabled ← parseBool d
      return toString
        (dlmm_pro_breaker_clear trippedKnown tripped actionsKnown actionsDisabled)
  | "dlmm_pro_access_open", [a, b, c, d, e, f, g, h, i] => do
      let isActive ← parseBool a
      let activationKnown ← parseBool b
      let eligible ← parseBool c
      let trippedKnown ← parseBool d
      let tripped ← parseBool e
      let actionsKnown ← parseBool f
      let actionsDisabled ← parseBool g
      let now ← parseNat h
      let activation ← parseNat i
      return toString
        (dlmm_pro_access_open isActive activationKnown eligible trippedKnown tripped
          actionsKnown actionsDisabled now activation)
  | "dlmm_pro_candidate_admitted", [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o,
      p, q, r, s, t, u, v, w] => do
      let venueOk ← parseBool a
      let priceOk ← parseBool b
      let tickKnown ← parseBool c
      let scheduleKnown ← parseBool d
      let isActive ← parseBool e
      let eligible ← parseBool f
      let activationKnown ← parseBool g
      let trippedKnown ← parseBool h
      let tripped ← parseBool i
      let actionsKnown ← parseBool j
      let actionsDisabled ← parseBool k
      let tvlKnown ← parseBool l
      let volumePos ← parseBool m
      let feeKnown ← parseBool n
      let ageKnown ← parseBool o
      let now ← parseNat p
      let activation ← parseNat q
      let tvl ← parseNat r
      let feeApr ← parseNat s
      let age ← parseNat t
      let tvlFloor ← parseNat u
      let feeAprFloor ← parseNat v
      let ageFloor ← parseNat w
      return toString
        (dlmm_pro_candidate_admitted venueOk priceOk tickKnown scheduleKnown isActive
          eligible activationKnown trippedKnown tripped actionsKnown actionsDisabled
          tvlKnown volumePos feeKnown ageKnown now activation tvl feeApr age tvlFloor
          feeAprFloor ageFloor)
  | "clmm_dlmm_pro_candidate_admitted", args => do
      if args.length != 44 then none
      let venue ← parseNatArg args 0
      let is_venue ← parseBoolArg args 1
      let price_pos ← parseBoolArg args 2
      let tick_pos ← parseBoolArg args 3
      let tick_int ← parseBoolArg args 4
      let decimals_known ← parseBoolArg args 5
      let schedule_known ← parseBoolArg args 6
      let is_active ← parseBoolArg args 7
      let eligible ← parseBoolArg args 8
      let activation_known ← parseBoolArg args 9
      let breaker_clear ← parseBoolArg args 10
      let actions_clear ← parseBoolArg args 11
      let safe ← parseBoolArg args 12
      let tvl_known ← parseBoolArg args 13
      let volume_pos ← parseBoolArg args 14
      let fee_apr_known ← parseBoolArg args 15
      let age_known ← parseBoolArg args 16
      let sol_quote ← parseBoolArg args 17
      let sol_quote_only ← parseBoolArg args 18
      let volume30m_known ← parseBoolArg args 19
      let fee_tvl30m_known ← parseBoolArg args 20
      let fee_tvl1h_known ← parseBoolArg args 21
      let base_fee_known ← parseBoolArg args 22
      let launchpad_present ← parseBoolArg args 23
      let require_launchpad ← parseBoolArg args 24
      let has_fee_scheduler ← parseBoolArg args 25
      let require_fee_scheduler ← parseBoolArg args 26
      let tvl_cents ← parseNatArg args 27
      let fee_apr_hundredths ← parseNatArg args 28
      let age_seconds ← parseNatArg args 29
      let volume30m_cents ← parseNatArg args 30
      let fee_tvl30m_ppm ← parseNatArg args 31
      let fee_tvl1h_ppm ← parseNatArg args 32
      let base_fee_ppm ← parseNatArg args 33
      let now_ms ← parseNatArg args 34
      let activation_ms ← parseNatArg args 35
      let min_tvl_cents ← parseNatArg args 36
      let min_fee_apr_hundredths ← parseNatArg args 37
      let min_pool_age_seconds ← parseNatArg args 38
      let max_pool_age_seconds ← parseNatArg args 39
      let min_volume30m_cents ← parseNatArg args 40
      let min_fee_tvl30m_ppm ← parseNatArg args 41
      let min_fee_tvl1h_ppm ← parseNatArg args 42
      let min_base_fee_ppm ← parseNatArg args 43
      return toString
        (clmm_dlmm_pro_candidate_admitted venue
          is_venue price_pos tick_pos tick_int decimals_known schedule_known is_active eligible
          activation_known breaker_clear actions_clear safe tvl_known volume_pos fee_apr_known age_known
          sol_quote sol_quote_only volume30m_known fee_tvl30m_known fee_tvl1h_known base_fee_known launchpad_present require_launchpad
          has_fee_scheduler require_fee_scheduler tvl_cents fee_apr_hundredths age_seconds volume30m_cents fee_tvl30m_ppm fee_tvl1h_ppm
          base_fee_ppm now_ms activation_ms min_tvl_cents min_fee_apr_hundredths min_pool_age_seconds max_pool_age_seconds min_volume30m_cents
          min_fee_tvl30m_ppm min_fee_tvl1h_ppm min_base_fee_ppm)
  | "clmm_timebox_hit", [a, b] => do
      let age ← parseNat a
      let maxHold ← parseNat b
      return toString (clmm_timebox_hit age maxHold)
  | "dlmm_pro_timebox_hit", [a, b] => do
      let age ← parseNat a
      let maxHold ← parseNat b
      return toString (dlmm_pro_timebox_hit age maxHold)
  | "dlmm_pro_period_fee", [a, b, c, d] => do
      let cliff ← parseNat a
      let floor ← parseNat b
      let decay ← parseNat c
      let k ← parseNat d
      return toString (dlmm_pro_period_fee cliff floor decay k)
  | "dlmm_pro_sum_fee", [a, b, c, d] => do
      let cliff ← parseNat a
      let floor ← parseNat b
      let decay ← parseNat c
      let n ← parseNat d
      return toString (dlmm_pro_sum_fee cliff floor decay n)
  | "dlmm_pro_avg_fee", [a, b, c, d] => do
      let cliff ← parseNat a
      let floor ← parseNat b
      let decay ← parseNat c
      let n ← parseNat d
      return toString (dlmm_pro_avg_fee cliff floor decay n)
  -- Version policy enter-only halt (#499).
  | "versionPolicyBlocksAction", [a, b] => do
      let action ← parseNat a
      let blocksEnter ← parseBool b
      return toString (versionPolicyBlocksAction action blocksEnter)
  | "versionPolicyBlocksEnter", [a, b, c, d, e, f, g] => do
      let enabled ← parseBool a
      let override ← parseBool b
      let valid ← parseBool c
      let fresh ← parseBool d
      let verified ← parseBool e
      let inGrace ← parseBool f
      let versionBelow ← parseBool g
      return toString
        (versionPolicyBlocksEnter enabled override valid fresh verified inGrace versionBelow)
  -- Market-stage ENTER posture (Issue #574 Slice 3).
  | "market_stage_entry_action", [a, b] => do
      let enabled ← parseBool a
      let stageCode ← parseNat b
      return toString (market_stage_entry_action enabled stageCode)
  | "market_stage_blocks_enter", [a, b] => do
      let enabled ← parseBool a
      let stageCode ← parseNat b
      return toString (market_stage_blocks_enter enabled stageCode)
  | "market_stage_fee_floor_mult_bps", [a, b, c] => do
      let enabled ← parseBool a
      let stageCode ← parseNat b
      let multBps ← parseNat c
      return toString (market_stage_fee_floor_mult_bps enabled stageCode multBps)
  | "market_stage_size_mult_bps", [a, b, c] => do
      let enabled ← parseBool a
      let stageCode ← parseNat b
      let multBps ← parseNat c
      return toString (market_stage_size_mult_bps enabled stageCode multBps)
  -- Jupiter Swap V2 route selection + fail-closed verifier gates.
  | "jupiter_v2_route_action", [a, b, c, d] => do
      let mode ← parseNat a
      let available ← parseBool b
      let verified ← parseBool c
      let improves ← parseBool d
      return toString (jupiter_v2_route_action mode available verified improves)
  | "jupiter_v2_sim_gate", [a, b] => do
      let required ← parseBool a
      let complete ← parseBool b
      return toString (jupiter_v2_sim_gate required complete)
  | "jupiter_v2_rfq_gate", [a, b] => do
      let router ← parseBool a
      let original ← parseBool b
      return toString (jupiter_v2_rfq_gate router original)
  -- Jupiter Swap V2 net output + route selection + fee-cap/RFQ gates.
  | "jupiter_v2_net_out", [a, b, c, d, e] => do
      let gross ← parseNat a
      let feeBps ← parseNat b
      let extraFee ← parseNat c
      let priorityOut ← parseNat d
      let landingMicros ← parseNat e
      return toString (jupiter_v2_net_out gross feeBps extraFee priorityOut landingMicros)
  | "jupiter_v2_prefers_v2", [a, b, c] => do
      let v2Net ← parseNat a
      let v1Net ← parseNat b
      let minImprovementBps ← parseNat c
      return toString (jupiter_v2_prefers_v2 v2Net v1Net minImprovementBps)
  | "jupiter_v2_route_select", [a, b, c, d, e, f] => do
      let mode ← parseNat a
      let available ← parseBool b
      let verified ← parseBool c
      let feeKnown ← parseBool d
      let expiryOk ← parseBool e
      let improves ← parseBool f
      return toString
        (jupiter_v2_route_select mode available verified feeKnown expiryOk improves)
  | "jupiter_v2_v1_fee_cap_ok", [a, b] => do
      let configFeeOk ← parseBool a
      let hasComputeBudgetInstruction ← parseBool b
      return toString (jupiter_v2_v1_fee_cap_ok configFeeOk hasComputeBudgetInstruction)
  | "jupiter_v2_legacy_fee_cap_ok", [a, b, c, d] => do
      let instructionsValid ← parseBool a
      let effectiveLimit ← parseNat b
      let maxPrice ← parseNat c
      let maxFeeLamports ← parseNat d
      return toString
        (jupiter_v2_legacy_fee_cap_ok instructionsValid effectiveLimit maxPrice maxFeeLamports)
  | "jupiter_v2_fee_cap_ok", [a, b, c, d, e, f, g] => do
      let isV1 ← parseBool a
      let configFeeOk ← parseBool b
      let hasComputeBudgetInstruction ← parseBool c
      let legacyInstructionsValid ← parseBool d
      let effectiveLimit ← parseNat e
      let maxPrice ← parseNat f
      let maxFeeLamports ← parseNat g
      return toString
        (jupiter_v2_fee_cap_ok isV1 configFeeOk hasComputeBudgetInstruction
          legacyInstructionsValid effectiveLimit maxPrice maxFeeLamports)
  | "jupiter_v2_rfq_bytes_immutable", [a, b] => do
      let originalDigest ← parseNat a
      let candidateDigest ← parseNat b
      return toString (jupiter_v2_rfq_bytes_immutable originalDigest candidateDigest)
  | "jupiter_v2_rfq_submit_ok", [a, b, c, d, e, f] => do
      let mode ← parseNat a
      let requiresImmutability ← parseBool b
      let signed ← parseBool c
      let verified ← parseBool d
      let originalDigest ← parseNat e
      let candidateDigest ← parseNat f
      return toString
        (jupiter_v2_rfq_submit_ok mode requiresImmutability signed verified originalDigest
          candidateDigest)
  -- Marketplace config packs and copy-signal v2 (#500).
  | "copy_signal_v2_effective_cap", [a, b, c] => do
      let validSignal ← parseBool a
      let localCap ← parseNat b
      let weightBps ← parseNat c
      return toString (copy_signal_v2_effective_cap validSignal localCap weightBps)
  | "copy_signal_v2_follower_action", [a, b, c] => do
      let localExit ← parseBool a
      let validSignal ← parseBool b
      let creatorAction ← parseNat c
      return toString (copy_signal_v2_follower_action localExit validSignal creatorAction)
  | "config_pack_install_ok", [a, b, c] => do
      let forbiddenKey ← parseBool a
      let nonPaperTokenMode ← parseBool b
      let paperTradingFalse ← parseBool c
      let result :=
        config_pack_install_ok forbiddenKey nonPaperTokenMode paperTradingFalse
      return toString result.1 ++ ":" ++ toString result.2
  | "blizz_verdict_disqualifies", [a] => do
      let code ← parseNat a
      return toString (blizz_verdict_disqualifies code)
  | "blizz_boost_included", [a, b] => do
      let allowlisted ← parseBool a
      let code ← parseNat b
      return toString (blizz_boost_included allowlisted code)
  -- Runner dip-entry lifecycle + realized observation-window floors.
  | "provably_unfilled_single_sided_y", [a, b, c, d, e, f, g, h, i, j] => do
      let entryX ← parseNat a
      let entryY ← parseNat b
      let fees ← parseNat c
      let rewards ← parseNat d
      let active ← parseSigned e
      let upper ← parseSigned f
      let paper ← parseBool g
      let neverRange ← parseBool h
      let liveX ← parseNat i
      let liveY ← parseNat j
      return
        toString
          (provably_unfilled_single_sided_y entryX entryY fees rewards active upper paper
            neverRange liveX liveY)
  | "plan_chase_up_band", [a, b, c] => do
      let active ← parseSigned a
      let dip ← parseSigned b
      let half ← parseSigned c
      return renderOptSignedPair (plan_chase_up_band active dip half)
  | "runner_relist_action", [a, b, c, d, e] => do
      let filled ← parseBool a
      let actionable ← parseBool b
      let active ← parseSigned c
      let lower ← parseSigned d
      let upper ← parseSigned e
      return toString (runner_relist_action filled actionable active lower upper)
  | "realized_tir_min_tracked_ms", [a, b, c, d] => do
      let scan ← parseNat a
      let floor ← parseNat b
      let hasOverride ← parseBool c
      let override ← parseNat d
      return toString (realized_tir_min_tracked_ms scan floor hasOverride override)
  | "net_bleed_min_age_ms", [a, b, c] => do
      let floor ← parseNat a
      let hasOverride ← parseBool b
      let override ← parseNat c
      return toString (net_bleed_min_age_ms floor hasOverride override)
  -- Stats-source comparability. Numeric encoding (pinned by TS parity):
  -- 1 = datapi, 2 = geckoterminal, 0 = any unmeasured source (heuristic /
  -- unknown / undefined / legacy). Ids > 2 are invalid and fail closed as
  -- unmeasured in the kernel; hosts encode them as 0.
  | "stats_source_measured", [a] => do
      let id ← parseNat a
      return toString (stats_source_measured id)
  | "stats_source_comparable", [a, b] => do
      let current ← parseNat a
      let reference ← parseNat b
      return toString (stats_source_comparable current reference)
  -- Settlement retry state machine (`retryableJob`): 0 = terminal,
  -- 1 = retryable, 2 = prepared-no-signature (never re-quoted),
  -- 3 = retryable after proven blockhash expiry (dead signature cleared).
  | "settlement_retry_state", [a, b, c, d] => do
      let preparedNoSig ← parseBool a
      let transient ← parseBool b
      let expired ← parseBool c
      let blockhashExpiredConfirmed ← parseBool d
      return toString
        (settlement_retry_state preparedNoSig transient expired blockhashExpiredConfirmed)
  | "systemone_cohort_floor", [a] => do
      let minSamples ← parseNat a
      return toString (systemone_cohort_floor minSamples)
  | "systemone_promotion_ready",
      [a, b, c, d, e, f, g, h, i, j, k] => do
      let total ← parseNat a
      let high ← parseNat b
      let low ← parseNat c
      let minSamples ← parseNat d
      let avgLift ← parseBool e
      let highAvgPos ← parseBool f
      let winNonNeg ← parseBool g
      let pfLift ← parseBool h
      let calibration ← parseBool i
      let brierBeats ← parseBool j
      let singleProvider ← parseBool k
      return toString (systemone_promotion_ready total high low minSamples avgLift
        highAvgPos winNonNeg pfLift calibration brierBeats singleProvider)
  | "token_block_row_blocks_enter", [a, b, c, d] => do
      let base ← parseBool a
      let hasRow ← parseBool b
      let nowMs ← parseNat c
      let expMs ← parseNat d
      return toString (token_block_row_blocks_enter base hasRow nowMs expMs)
  -- Config unit kernels (Issue #888 Phase 2): volatility price-bps + wall-clock cycles.
  | "volatility_price_bps_milli", [a, b] => do
      let stddevMilliBins ← parseNat a
      let binStepBps ← parseNat b
      return toString (volatility_price_bps_milli stddevMilliBins binStepBps)
  | "is_high_volatility_price_bps", [a, b, c] => do
      let stddevMilliBins ← parseNat a
      let binStepBps ← parseNat b
      let thresholdBps ← parseNat c
      return toString (is_high_volatility_price_bps stddevMilliBins binStepBps thresholdBps)
  | "effective_cycles_for_duration", [a, b] => do
      let durationMs ← parseNat a
      let cycleMs ← parseNat b
      return toString (effective_cycles_for_duration durationMs cycleMs)
  -- W13 falling-knife hysteresis kernels.
  | "falling_knife_recovery_floor_bps", [a, b] => do
      let dropFloorBps ← parseNat a
      let hysteresisBps ← parseNat b
      return toString (falling_knife_recovery_floor_bps dropFloorBps hysteresisBps)
  | "falling_knife_fresh_trip", [a, b, c, d, e] => do
      let driftKnown ← parseBool a
      let hasNonMajor ← parseBool b
      let changeKnown ← parseBool c
      let changeBps ← parseSigned d
      let dropFloorBps ← parseNat e
      return toString
        (falling_knife_fresh_trip driftKnown hasNonMajor changeKnown changeBps dropFloorBps)
  | "falling_knife_active_window", [a, b, c, d] => do
      let hasLastTrip ← parseBool a
      let lastTripAtMs ← parseNat b
      let nowMs ← parseNat c
      let cooldownMs ← parseNat d
      return toString
        (falling_knife_active_window hasLastTrip lastTripAtMs nowMs cooldownMs)
  | "falling_knife_change_recovered", [a, b, c, d] => do
      let changeKnown ← parseBool a
      let changeBps ← parseSigned b
      let dropFloorBps ← parseNat c
      let hysteresisBps ← parseNat d
      return toString
        (falling_knife_change_recovered changeKnown changeBps dropFloorBps hysteresisBps)
  | "falling_knife_recovered", [a, b, c, d, e, f, g, h, i] => do
      let hasNonMajor ← parseBool a
      let hasLastTrip ← parseBool b
      let lastTripAtMs ← parseNat c
      let nowMs ← parseNat d
      let cooldownMs ← parseNat e
      let changeKnown ← parseBool f
      let changeBps ← parseSigned g
      let dropFloorBps ← parseNat h
      let hysteresisBps ← parseNat i
      return toString
        (falling_knife_recovered hasNonMajor hasLastTrip lastTripAtMs nowMs cooldownMs
          changeKnown changeBps dropFloorBps hysteresisBps)
  | "falling_knife_mode", [a, b, c, d, e, f, g, h, i, j] => do
      let hasNonMajor ← parseBool a
      let driftKnown ← parseBool b
      let changeKnown ← parseBool c
      let changeBps ← parseSigned d
      let dropFloorBps ← parseNat e
      let hysteresisBps ← parseNat f
      let hasLastTrip ← parseBool g
      let lastTripAtMs ← parseNat h
      let nowMs ← parseNat i
      let cooldownMs ← parseNat j
      return toString
        (falling_knife_mode hasNonMajor driftKnown changeKnown changeBps dropFloorBps
          hysteresisBps hasLastTrip lastTripAtMs nowMs cooldownMs)
  | "falling_knife_blocked", [a, b, c, d, e, f, g, h, i, j] => do
      let hasNonMajor ← parseBool a
      let driftKnown ← parseBool b
      let changeKnown ← parseBool c
      let changeBps ← parseSigned d
      let dropFloorBps ← parseNat e
      let hysteresisBps ← parseNat f
      let hasLastTrip ← parseBool g
      let lastTripAtMs ← parseNat h
      let nowMs ← parseNat i
      let cooldownMs ← parseNat j
      return toString
        (falling_knife_blocked hasNonMajor driftKnown changeKnown changeBps dropFloorBps
          hysteresisBps hasLastTrip lastTripAtMs nowMs cooldownMs)
  | "falling_knife_tripped_at", [a, b, c, d, e, f, g, h, i, j] => do
      let hasNonMajor ← parseBool a
      let driftKnown ← parseBool b
      let changeKnown ← parseBool c
      let changeBps ← parseSigned d
      let dropFloorBps ← parseNat e
      let hysteresisBps ← parseNat f
      let hasLastTrip ← parseBool g
      let lastTripAtMs ← parseNat h
      let nowMs ← parseNat i
      let cooldownMs ← parseNat j
      return renderOptNat
        (falling_knife_tripped_at hasNonMajor driftKnown changeKnown changeBps dropFloorBps
          hysteresisBps hasLastTrip lastTripAtMs nowMs cooldownMs)
  -- W13 normal-lane below-spot BidAsk kernels.
  | "normal_bidask_eligible", [a, b, c, d, e, f, g, h, i] => do
      let enabled ← parseBool a
      let isMajor ← parseBool b
      let binStepMilli ← parseNat c
      let dipOffsetPctMicros ← parseNat d
      let halfWidthBins ← parseNat e
      let maxBins ← parseNat f
      let minBandBins ← parseNat g
      let emptyMarginBins ← parseNat h
      let dipOffsetBins ← parseNat i
      return toString
        (normal_bidask_eligible enabled isMajor binStepMilli dipOffsetPctMicros halfWidthBins
          maxBins minBandBins emptyMarginBins dipOffsetBins)
  | "normal_bidask_band_bins", [a, b, c, d, e] => do
      let halfWidthBins ← parseNat a
      let maxBins ← parseNat b
      let minBandBins ← parseNat c
      let emptyMarginBins ← parseNat d
      let dipOffsetBins ← parseNat e
      return toString
        (normal_bidask_band_bins halfWidthBins maxBins minBandBins emptyMarginBins dipOffsetBins)
  | "normal_bidask_upper_bin", [a, b, c] => do
      let activeBinId ← parseSigned a
      let emptyMarginBins ← parseNat b
      let dipOffsetBins ← parseNat c
      return toString (normal_bidask_upper_bin activeBinId emptyMarginBins dipOffsetBins)
  | "normal_bidask_lower_bin", [a, b, c, d, e, f] => do
      let activeBinId ← parseSigned a
      let halfWidthBins ← parseNat b
      let maxBins ← parseNat c
      let minBandBins ← parseNat d
      let emptyMarginBins ← parseNat e
      let dipOffsetBins ← parseNat f
      return toString
        (normal_bidask_lower_bin activeBinId halfWidthBins maxBins minBandBins emptyMarginBins
          dipOffsetBins)
  -- W13 normal-bidask filled-position time stop (filled-timebox family).
  | "filled_timebox_exit", [a, b, c, d] => do
      let ageMs ← parseNat a
      let maxHoldMs ← parseNat b
      let filled ← parseBool c
      let recoveredSinceFill ← parseBool d
      return toString (filled_timebox_exit ageMs maxHoldMs filled recoveredSinceFill)
  -- W13 TA-exhaustion relative profit-floor kernels.
  | "ta_min_net_pct_cents", [a, b] => do
      let deployedCents ← parseNat a
      let minNetBps ← parseNat b
      return toString (ta_min_net_pct_cents deployedCents minNetBps)
  | "ta_effective_min_net_cents", [a, b, c] => do
      let deployedCents ← parseNat a
      let minNetUsdCents ← parseNat b
      let minNetBps ← parseNat c
      return toString (ta_effective_min_net_cents deployedCents minNetUsdCents minNetBps)
  | "ta_pnl_gate_relative", [a, b, c, d, e, f] => do
      let known ← parseBool a
      let netNeg ← parseBool b
      let netMagCents ← parseNat c
      let deployedCents ← parseNat d
      let minNetUsdCents ← parseNat e
      let minNetBps ← parseNat f
      return toString
        (ta_pnl_gate_relative known netNeg netMagCents deployedCents minNetUsdCents minNetBps)
  -- W14 downtrend + micro-cap entry guard kernels.
  | "downtrend_guard_verdict_bps", [a, b, c, d, e, f, g] => do
      let guardEnabled ← parseBool a
      let drawdownKnown ← parseBool b
      let drawdownBps ← parseSigned c
      let change24hKnown ← parseBool d
      let change24hBps ← parseSigned e
      let change1hKnown ← parseBool f
      let change1hBps ← parseSigned g
      return toString
        (downtrend_guard_verdict_bps guardEnabled drawdownKnown change24hKnown change1hKnown
          drawdownBps change24hBps change1hBps)
  | "mcap_floor_verdict_micro", [a, b, c, d] => do
      let tokenKnown ← parseBool a
      let tokenMcapMicro ← parseSigned b
      let floorKnown ← parseBool c
      let minMcapMicro ← parseSigned d
      return toString
        (mcap_floor_verdict_micro tokenKnown tokenMcapMicro floorKnown minMcapMicro)
  | "downtrend_and_mcap_guard_verdict", [a, b, c, d, e, f, g, h, i, j, k, l] => do
      let isMajor ← parseBool a
      let guardEnabled ← parseBool b
      let tokenKnown ← parseBool c
      let tokenMcapMicro ← parseSigned d
      let floorKnown ← parseBool e
      let minMcapMicro ← parseSigned f
      let drawdownKnown ← parseBool g
      let drawdownBps ← parseSigned h
      let change24hKnown ← parseBool i
      let change24hBps ← parseSigned j
      let change1hKnown ← parseBool k
      let change1hBps ← parseSigned l
      return toString
        (downtrend_and_mcap_guard_verdict isMajor guardEnabled tokenKnown tokenMcapMicro
          floorKnown minMcapMicro drawdownKnown drawdownBps change24hKnown change24hBps
          change1hKnown change1hBps)
  -- W14 repeated-tremor bounce-exit kernel.
  | "tremor_step",
      a :: b :: c :: d :: e :: f :: g :: h :: i :: j :: k :: l :: m :: n :: rest => do
      let valid ← parseBool a
      let minDrops ← parseNat b
      let pnlBps ← parseSigned c
      let nowMs ← parseSigned d
      let windowMs ← parseNat e
      let dropBps ← parseSigned f
      let severeDropBps ← parseSigned g
      let rearmBps ← parseSigned h
      let bounceExitBps ← parseSigned i
      let rebreakBps ← parseSigned j
      let inDip ← parseBool k
      let hasRecovered ← parseBool l
      let severeKnown ← parseBool m
      let severeHitAt ← parseSigned n
      let timestamps ← parseSignedList rest
      let prior : TremorState :=
        { timestamps := timestamps,
          inDip := inDip,
          severeHitAt := if severeKnown then some severeHitAt else none,
          hasRecoveredSinceArm := hasRecovered }
      let result := tremor_step valid minDrops pnlBps nowMs windowMs dropBps severeDropBps
        rearmBps bounceExitBps rebreakBps prior
      return renderTremorResult result
  -- W15 maker-unwind policy kernel.
  | "maker_unwind_gas_bps", [a, b] => do
      let sizeMicro ← parseNat a
      let gasMicro ← parseNat b
      return renderOptNat (maker_unwind_gas_bps sizeMicro gasMicro)
  | "evaluate_maker_unwind",
      a :: b :: c :: d :: e :: f :: g :: h :: i :: j :: k :: l :: m :: n :: o :: p :: q :: r ::
        s :: t :: u :: v :: [] => do
      let oorCode ← parseNat a
      let activeBinId ← parseSigned b
      let binStep ← parseNat c
      let hasTokenX ← parseBool d
      let isQuote ← parseBool e
      let positionSizeMicro ← parseNat f
      let unrealizedPnlBps ← parseSigned g
      let recentDriftBps ← parseSigned h
      let estimatedTakerImpactBps ← parseSigned i
      let baseFeeRateBps ← parseSigned j
      let relistGasCostMicro ← parseNat k
      let startedKnown ← parseBool l
      let started ← parseSigned m
      let nowMs ← parseSigned n
      let lossCapBreached ← parseBool o
      let enabled ← parseBool p
      let widthBins ← parseNat q
      let minOffsetBins ← parseNat r
      let maxTimeoutMs ← parseNat s
      let maxLossBps ← parseSigned t
      let minExpectedSaveBps ← parseSigned u
      let maxDowntrendBps ← parseSigned v
      let input : MakerUnwindInput :=
        { oorCode := oorCode, activeBinId := activeBinId, binStep := binStep,
          hasTokenX := hasTokenX, isQuoteStableOrSolX := isQuote,
          positionSizeMicro := positionSizeMicro, unrealizedPnlBps := unrealizedPnlBps,
          recentDriftBps := recentDriftBps,
          estimatedTakerImpactBps := estimatedTakerImpactBps,
          baseFeeRateBps := baseFeeRateBps, relistGasCostMicro := relistGasCostMicro,
          unwindStartedAtMs := if startedKnown then some started else none,
          nowMs := nowMs, lossCapBreached := lossCapBreached }
      let config : MakerUnwindConfig :=
        { enabled := enabled, widthBins := widthBins, minOffsetBins := minOffsetBins,
          maxTimeoutMs := maxTimeoutMs, maxLossBps := maxLossBps,
          minExpectedSaveBps := minExpectedSaveBps, maxDowntrendBps := maxDowntrendBps }
      let verdict := evaluate_maker_unwind input config
      return s!"{verdict.action}|{verdict.reason}|{verdict.lowerBinId}|{verdict.upperBinId}|{verdict.expectedEdgeBps}|{verdict.timeoutAtMs}|{verdict.remainingMs}"
  -- W16 companion command guard kernel.
  | "companion_cmd_guard", [a, b, c, d, e, f, g, h] => do
      let chatAllowlisted ← parseBool a
      let commandCode ← parseNat b
      let mutationsEnabled ← parseBool c
      let sensitiveKey ← parseBool d
      let confirmed ← parseBool e
      let nowMs ← parseSigned f
      let expiresAtMs ← parseSigned g
      let ttlMs ← parseSigned h
      return toString
        (companion_cmd_guard chatAllowlisted commandCode mutationsEnabled sensitiveKey confirmed
          nowMs expiresAtMs ttlMs)
  -- Cumulative route-intermediate spend authorization kernel.
  | "intermediate_spend_allowed", [a, b, c] => do
      let budget ← parseNat a
      let spent ← parseNat b
      let amount ← parseNat c
      return toString (intermediate_spend_allowed budget spent amount)
  -- Quantized decision-core guards (decide-guards family).
  | "hold_bias_in_range_non_underwater", [a, b, c, d, e] => do
      let enabled ← parseBool a
      let outOfRange ← parseBool b
      let known ← parseBool c
      let current ← parseSigned d
      let deposited ← parseSigned e
      return toString (hold_bias_in_range_non_underwater enabled outOfRange known current deposited)
  | "yield_regression_code",
      a :: b :: c :: d :: e :: f :: g :: h :: i :: j :: k :: [] => do
      let mature ← parseBool a
      let isLaunch ← parseBool b
      let datapi ← parseBool c
      let hbEnabled ← parseBool d
      let outOfRange ← parseBool e
      let hbKnown ← parseBool f
      let currentApr ← parseSigned g
      let entryApr ← parseSigned h
      let regression ← parseSigned i
      let currentMicro ← parseSigned j
      let depositedMicro ← parseSigned k
      return toString (yield_regression_code mature isLaunch datapi hbEnabled outOfRange hbKnown
        currentApr entryApr regression currentMicro depositedMicro)
  | "trailing_confirm_fires", [a, b, c, d] => do
      let isLaunch ← parseBool a
      let breached ← parseBool b
      let count ← parseNat c
      let required ← parseNat d
      return toString (trailing_confirm_fires isLaunch breached count required)
  | "hot_window_exit_code", [a, b, c, d, e, f, g] => do
      let modeHot ← parseBool a
      let halted ← parseBool b
      let outOfRange ← parseBool c
      let ageKnown ← parseBool d
      let holdKnown ← parseBool e
      let ageMs ← parseNat f
      let holdMaxMs ← parseNat g
      return toString (hot_window_exit_code modeHot halted outOfRange ageKnown holdKnown ageMs holdMaxMs)
  | "loss_cap_breached", [a, b, c, d, e, f] => do
      let valid ← parseBool a
      let deposited ← parseNat b
      let current ← parseSigned c
      let fees ← parseNat d
      let rewards ← parseNat e
      let floorBps ← parseNat f
      return toString (loss_cap_breached valid deposited current fees rewards floorBps)
  | "il_dominance_fires", [a, b, c, d, e, f, g, h] => do
      let enabled ← parseBool a
      let outOfRange ← parseBool b
      let known ← parseBool c
      let hodl ← parseSigned d
      let current ← parseSigned e
      let fees ← parseSigned f
      let factor ← parseNat g
      let minMicro ← parseNat h
      return toString (il_dominance_fires enabled outOfRange known hodl current fees factor minMicro)
  | "exit_ladder_code", [a, b, c, d, e, f, g, h] => do
      let lossCap ← parseBool a
      let ta ← parseBool b
      let ilDom ← parseBool c
      let yieldReg ← parseBool d
      let feeDecay ← parseBool e
      let feeIl ← parseBool f
      let volumeAuth ← parseBool g
      let trailing ← parseBool h
      return toString (exit_ladder_code lossCap ta ilDom yieldReg feeDecay feeIl volumeAuth trailing)
  | "exit_ladder_confidence_ppm", [a] => do
      let code ← parseNat a
      return toString (exit_ladder_confidence_ppm code)
  | "pre_candidate_reject_code", [a, b, c] => do
      let ta ← parseBool a
      let drift ← parseBool b
      let feeIl ← parseBool c
      return toString (pre_candidate_reject_code ta drift feeIl)
  -- TA indicator fixed-point decisions (TA slice).
  | "ta_fib_support_bps", [a, b, c] => do
      let high ← parseNat a
      let low ← parseNat b
      let current ← parseNat c
      return toString (ta_fib_support_bps high low current)
  | "ta_fib_broken", [a, b, c] => do
      let high ← parseNat a
      let low ← parseNat b
      let current ← parseNat c
      return toString (ta_fib_broken high low current)
  | "ta_fib_at_fib", [a, b, c] => do
      let high ← parseNat a
      let low ← parseNat b
      let current ← parseNat c
      return toString (ta_fib_at_fib high low current)
  | "ta_fib_at_support", [a, b, c, d] => do
      let high ← parseNat a
      let low ← parseNat b
      let current ← parseNat c
      let pct ← parseBool d
      return toString (ta_fib_at_support high low current pct)
  | "ta_ath_bidask_proximity", [a, b, c] => do
      let current ← parseNat a
      let ath ← parseNat b
      let known ← parseBool c
      return toString (ta_ath_bidask_proximity current ath known)
  -- Range-stats integer counters.
  | "range_stats_advance", [a, b, c, d, e, f] => do
      let hasPrev ← parseBool a
      let prevIn ← parseNat b
      let prevTracked ← parseNat c
      let prevLast ← parseNat d
      let now ← parseNat e
      let inRange ← parseBool f
      let result := range_stats_advance hasPrev prevIn prevTracked prevLast now inRange
      return s!"{result.in_range_ms}|{result.tracked_ms}|{result.last_observed_at_ms}"
  | "range_stats_trusted", [a, b, c, d] => do
      let hasStats ← parseBool a
      let tracked ← parseNat b
      let inRangeValid ← parseBool c
      let minTracked ← parseNat d
      return toString (range_stats_trusted hasStats tracked inRangeValid minTracked)
  -- System One pure advisory math.
  | "systemone_drain_label", [a, b, c, d] => do
      let entry ← parseNat a
      let peak ← parseNat b
      let last ← parseNat c
      let count ← parseNat d
      return toString (systemone_drain_label entry peak last count)
  | "systemone_wash_label", [a, b, c] => do
      let peak ← parseNat a
      let last ← parseNat b
      let count ← parseNat c
      return toString (systemone_wash_label peak last count)
  | "systemone_spike_label", [a, b, c] => do
      let peak ← parseNat a
      let last ← parseNat b
      let count ← parseNat c
      return toString (systemone_spike_label peak last count)
  | "systemone_stress_halve", [a, b, c, d, e, f, g] => do
      let paper ← parseBool a
      let enabled ← parseBool b
      let ok ← parseBool c
      let stress ← parseNat d
      let threshold ← parseNat e
      let full ← parseNat f
      let minSize ← parseNat g
      let result := systemone_stress_halve paper enabled ok stress threshold full minSize
      return s!"{result.halved}|{result.floored}|{result.size_micro}"
  | "systemone_within_daily_budget", [a, b] => do
      let budget ← parseNat a
      let spend ← parseNat b
      return toString (systemone_within_daily_budget budget spend)
  | "systemone_chunk_count", [a, b] => do
      let count ← parseNat a
      let maxPerCall ← parseNat b
      return toString (systemone_chunk_count count maxPerCall)
  | "systemone_volatility_bucket", [a, b] => do
      let has ← parseBool a
      let milli ← parseSigned b
      return toString (systemone_volatility_bucket has milli)
  | "systemone_drift_bucket", [a, b] => do
      let has ← parseBool a
      let bins ← parseSigned b
      return toString (systemone_drift_bucket has bins)
  -- AX-CAP derived capital policy (integer micro-USD / bps).
  | "derive_capital_policy", [a, b, c, d, e, f, g, h, i, j, k] => do
      let enabled ← parseBool a
      let equityMicro ← parseSigned b
      let perPositionBps ← parseSigned c
      let deployedBps ← parseSigned d
      let staticMaxPositions ← parseSigned e
      let staticCeilingMicro ← parseSigned f
      let fixedOverheadMicro ← parseSigned g
      let overheadMultipleBps ← parseSigned h
      let prepSlippageBps ← parseSigned i
      let overheadKnown ← parseBool j
      let staticMinTicketFloorMicro ← parseSigned k
      let result :=
        derive_capital_policy enabled equityMicro perPositionBps deployedBps
          staticMaxPositions staticCeilingMicro fixedOverheadMicro overheadMultipleBps
          prepSlippageBps overheadKnown staticMinTicketFloorMicro
      return
        s!"{result.status}|{result.binding}|{result.minTicketFloorMicro}|{result.ticketMicro}|{result.deployedCeilingMicro}|{result.maxPositions}"
  -- LP risk-budget + fractional-Kelly sizing (integer micro-USD / bps).
  | "risk_budget_kelly",
      [a, b, c, d, e, f, g, h, i, j, k, l, m, n] => do
      let equityMicro ← parseNat a
      let staticCeilingMicro ← parseNat b
      let riskBps ← parseNat c
      let stopBps ← parseNat d
      let costBps ← parseNat e
      let overheadMicro ← parseNat f
      let winBps ← parseNat g
      let winReturnBps ← parseNat h
      let lossReturnBps ← parseNat i
      let fractionBps ← parseNat j
      let sampleCount ← parseNat k
      let minSamples ← parseNat l
      let minScaleBps ← parseNat m
      let maxScaleBps ← parseNat n
      let result :=
        risk_budget_kelly equityMicro staticCeilingMicro riskBps stopBps costBps
          overheadMicro winBps winReturnBps lossReturnBps fractionBps sampleCount
          minSamples minScaleBps maxScaleBps
      return
        s!"{result.riskBudgetSizeMicroUsd}|{result.kellyMultiplierBps}|{result.finalSizeMicroUsd}"
  -- Wave-riding exit integer state machine (Issue #554).
  | "wave_riding_step",
      [a, b, c, d, e, f, g, h, i, j, k, l, m, n, o] => do
      let securityBreach ← parseBool a
      let pnlBps ← parseSigned b
      let prevPeakBps ← parseSigned c
      let prevStage ← parseNat d
      let prevFloorBps ← parseSigned e
      let prevArmed ← parseBool f
      let holdMs ← parseNat g
      let hardStopLossBps ← parseNat h
      let tp1Bps ← parseNat i
      let tp2Bps ← parseNat j
      let tp3Bps ← parseNat k
      let softGivebackBps ← parseNat l
      let tightGivebackBps ← parseNat m
      let stagnantMs ← parseNat n
      let stagnantMinPnlBps ← parseSigned o
      let result :=
        wave_riding_step securityBreach pnlBps prevPeakBps prevStage prevFloorBps prevArmed
          holdMs hardStopLossBps tp1Bps tp2Bps tp3Bps softGivebackBps tightGivebackBps
          stagnantMs stagnantMinPnlBps
      return
        s!"{result.action}|{result.reason}|{result.nextPeakBps}|{result.nextStage}|{result.nextFloorBps}|{result.nextArmed}"
  -- Net-EV entry verdict integer kernel.
  | "net_ev_verdict", [a, b, c, d, e, f, g, h] => do
      let feesKnown ← parseBool a
      let ilKnown ← parseBool b
      let costKnown ← parseBool c
      let expectedFeesMicro ← parseSigned d
      let expectedIlMicro ← parseSigned e
      let roundTripCostMicro ← parseSigned f
      let minNetMicro ← parseSigned g
      let minFeeToCostRatioBps ← parseSigned h
      let result :=
        net_ev_verdict feesKnown ilKnown costKnown expectedFeesMicro expectedIlMicro
          roundTripCostMicro minNetMicro minFeeToCostRatioBps
      return s!"{result.status}|{result.reason}|{renderOptSigned result.netEvMicro}"
  -- Guarded sub-dust burn eligibility integer kernel.
  | "ata_dust_burn_verdict", [a, b, c, d, e, f, g, h, i, j, k, l, m] => do
      let enabled ← parseBool a
      let valuationKnown ← parseBool b
      let dustLamports ← parseNat c
      let maxDustLamports ← parseNat d
      let dustUsdMicros ← parseNat e
      let maxDustUsdMicros ← parseNat f
      let isMajor ← parseBool g
      let isFrozen ← parseBool h
      let token2022Safe ← parseBool i
      let inOpenPosition ← parseBool j
      let inActiveSettlement ← parseBool k
      let inPendingFeeConversion ← parseBool l
      let isBotManaged ← parseBool m
      return toString (ata_dust_burn_verdict enabled valuationKnown dustLamports
        maxDustLamports dustUsdMicros maxDustUsdMicros isMajor isFrozen token2022Safe
        inOpenPosition inActiveSettlement inPendingFeeConversion isBotManaged)
  | _, _ => none

def main (args : List String) : IO UInt32 := do
  match args with
  | kernel :: rest =>
      match runKernel kernel rest with
      | some out => do
          IO.println out
          return 0
      | none =>
          IO.eprintln s!"prism-kernels: bad kernel or args: {kernel} {rest}"
          return 2
  | [] =>
      IO.eprintln "usage: prism-kernels <kernel> <args...>"
      return 2
