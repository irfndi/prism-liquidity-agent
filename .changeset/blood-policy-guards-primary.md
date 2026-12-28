---
"prism-liquidity-agent": patch
---

Blood: flip the three pre-entry `policy-guards` gates (`lane_cap_allows`, `should_hold_for_supervised_approval`, `rebalance_direction_ok`) to the Blood kernel as the primary computation and delete the duplicated `laneCapAllows`, `shouldHoldForSupervisedApproval` and `rebalanceDirectionOk` TypeScript predicates. All three dispatch through `runBloodKernelPrimary` regardless of the opt-in worker/shadow flags and fail open per gate (lane allows, decision not held, rebalance allowed) when the Blood binary is missing, the worker crashes or times out, the response is malformed, or the host input is out of domain. The committed policy-guard fixture expectations and parity script remain the frozen oracle; float/extra-semantics subkernels (`active_depth_cap_cents`, `entry_range_compatible`) stay TypeScript.
