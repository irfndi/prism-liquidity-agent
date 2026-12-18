---
"prism-liquidity-agent": patch
---

chore(formal): reconcile the Lean `dynamic_max_ticket_cents`/percentage-ceiling kernels with production semantics, wire all previously unlinked kernels and parity vectors, add Settlement/PositionsRisk/Proposals/Cooldown everystate TLA+ models (zero Java) with negative controls and a real trace-conformance test, and harden the verification gate (Lean soundness grep, `LEAN_PARITY_REQUIRED=1`, complete `.cfg` registry).
