---
"prism-liquidity-agent": minor
---

Make the `exit-impact` Blood kernel family primary on the AX-X exit-impact ENTER skip gate (Phase 4 batch 19): the worst-case exit-leg quote result is compared against the spot value through the Blood `exit_impact_blocks_units` kernel over the quantized 1e-12 USD legs and the 1e-7-unit fractional-basis-point cap. The mirrored TypeScript comparison (`exceedsExitImpactFixedUsd` / `blocksAtFixedUsd`) is deleted and frozen as `scripts/blood/oracle-exit-impact.ts`; the committed fixture, parity check, Lean twin and kernel tests remain the contract, and an unavailable kernel fails closed (skipping the ENTER audited) while the quote probe keeps its documented fail-open policy.
