---
"prism-liquidity-agent": minor
---

Move the first decision-assembly slice into Blood (orchestrator-v1 S4a): a new `candidate-gate` kernel family ports the `evaluateCandidateGates` quantized assembly (fee/IL ×1.5, volume-authenticity floor, bin-utilization floor, TVL floor, the ordered failing-leg list and the `passed` verdict) as pure integer decisions, exposed over a stateless `candidate_gate_inputs` / `candidate_gate_verdicts` orchestrator-v1 request-response pair. Adds a pure TypeScript oracle (`engine/blood-candidate-gates.ts`), a generated 102-case parity fixture (`native/blood/fixtures/candidate-gate-cases.json`), an orchestrator round-trip parity leg and a shadow comparison at the live `evaluateEnterCandidateVerdict` call site. Default off behind `PRISM_BLOOD_ORCHESTRATOR=shadow`; the TypeScript verdict stays authoritative and no live behaviour changes.
