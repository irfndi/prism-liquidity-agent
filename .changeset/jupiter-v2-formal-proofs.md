---
"prism-liquidity-agent": patch
---

Add formal verification coverage for Jupiter Swap V2 (Part of #498 §2): Lean 4 net-output preference, route-selection, V1/legacy fee-cap, and RFQ immutability/submit kernels with proved laws, differential parity vectors against the compiled kernels, a TLA+ quote→verify→compare→execute/fallback model with fee-cap-bypass and mutated-RFQ negative controls, and the `verify-jupiter-v2` skill.
