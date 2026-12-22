---
"prism-liquidity-agent": patch
---

Give the fee/IL EXIT one definition and put the launch lane back behind it.

The 0.5 fee/IL exit floor was written three times — the replay lane, the live lane and the launch lifecycle — and the launch copy had silently dropped the bin-utilization veto the other two carry. With the bin reserves unknown the IL concentration multiplier falls back to its 1x minimum, which inflates the ratio, so the launch lane could fire a capital-protection exit on a number the engine considers untrustworthy (and, symmetrically, could not be read as removable). Nothing about the launch posture justified the divergence: a launch position is mature by construction (its timebox owns the downside), but an untrustworthy ratio must not vote on any lane.

The rule now lives in `engine/fee-il-exit.ts` as one predicate — measured (Data API) fees, maturity, known bin utilization, ratio strictly below the floor. All three lanes call it, and all three gates are LEAN KERNEL INPUTS rather than a TS guard bolted beside the kernel: `fee_exit_fires` takes `(known, mature, bin_known, ratio)` so the bin-utilization veto is part of the proven predicate, with laws `fee_exit_requires_bin_known` and `fee_exit_launch_lane_requires_bin_known` stating it and a proof-carrying control (`bin_veto_is_the_only_difference`) showing a veto-less twin differs from the spec exactly on unknown bins. The parity vectors now compare the kernel against this predicate itself, not against a private mirror. Only provenance stays TypeScript-side: whether the ratio was measured, and the null-ratio path the Nat-typed kernel cannot take. A grid test pins that the replay and launch lanes return exactly the predicate's verdict across measured x bins-known x ratio, and a source scan fails if a private floor comparison reappears anywhere under engine/ or cli/, naming the three files it protects.

Behaviour change to note: a launch position whose bin reserves are unknown no longer fires the fee/IL exit; the timebox, volume-decay and drawdown rules are unchanged and still vote.
