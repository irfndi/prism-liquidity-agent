---
"prism-liquidity-agent": patch
---

Add fail-closed runtime invariant assertions for core money and position-state boundaries (`engine/invariants.ts`: finite/non-negative/positive numbers, non-empty identities, position records, entry-size outputs, settlement inputs, fee-conversion outputs) and adopt Effect v4 `Schema.TaggedError` for `InvariantViolationError` and the engine's pure domain errors.
