---
"prism-liquidity-agent": patch
---

Formalize the money-path invariants that changed this month in Lean 4 and in
Everystate TLA+, with a negative control for each.

- **Below-market entry-band margin contract.** New kernels
  (min_dip_offset_bins, fits_below_market_band, guard_below_market_bins,
  guard_accepts_below_market_band, clamp_dip_offset_to_guard) and laws prove
  that the band-fits predicate and the entry-range guard's own slippage budget
  are the same predicate, and that a planner clamped to the shared floor can
  never emit a band the guard rejects — for every raw offset and every half
  width. Proof-carrying controls show the unmargined floor (the shape the
  live-only break shipped) is rejected for every width. Differential parity
  vectors pin the kernels against the TypeScript guard.
- **Cooldown merge determinism.** New CooldownMergeTie spec: two positions
  exiting one pool in one cycle merge the persisted row by max horizon and max
  OOR count, and a horizon tie keeps the reason already persisted, so a
  same-duration second exit cannot relabel an active OOR cooldown. Controls
  fail exactly TieKeepsPersistedReason and HorizonIsMax. The reason choice is
  also kernelized (cooldown_merge_keeps_existing_reason) with a law tying it
  to the horizon winner.
- **Settlement sale-impact prefix split.** New SettlementPrefixProbe spec: the
  half/quarter/eighth probes spend at most three extra quotes after the
  full-size quote, a breaching-but-quotable eighth dust floor still sells
  rather than stranding the remainder, and a partial prefix is strictly
  smaller than the full amount. Controls fail exactly NeverStrands and
  ProbeBudget. Kernel laws prove the three-quote budget and that the resolver
  never strands a quotable remainder.
- **Pool-score integer penalty tiers.** Laws closing the worst-tier-wins
  structure around the existing pool_score_penalty_bps / pool_score_final
  twins: the final score is monotone in both the weighted score and the
  penalty tier, and can never exceed the raw weighted score or the ceiling.

Skills verify-cooldown-breaker and verify-settlement-composition are extended
and a new verify-entry-band-margin skill is added.
