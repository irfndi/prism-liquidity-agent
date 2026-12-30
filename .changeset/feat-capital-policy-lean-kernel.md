---
"prism-liquidity-agent": minor
---

Add the pure integer micro-USD Lean 4 kernel `derive_capital_policy` (plus `prism-kernels derive_capital_policy` probe subcommand, static-floor + monotonicity/fail-closed/floor-clamp laws with zero `sorry`) modeling the AX-CAP derived capital policy, and the additive bit-identical TypeScript projection `deriveCapitalPolicyInteger` in `engine/capital-policy-integer.ts` (semantic named status/binding/refusal codes, fresh frozen results, `staticMinTicketFloorMicro` folded into the floor) with Lean parity tests (`bench/capital-policy-lean-parity.test.ts`). No behaviour change to existing `deriveCapitalPolicy` callers.
