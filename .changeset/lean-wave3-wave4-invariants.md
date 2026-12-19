---
"prism-liquidity-agent": patch
---

Formal coverage for the merged Wave 3/4 financial & safety invariants: add Lean 4 kernels and universal laws (zero `sorry`/`axiom`) for time-in-range bounds and monotonicity (#504), the σ-adaptive range half-width under the 70-bin single-position ceiling, slot-aware equal-slot entry sizing bounds, the hard-capped priority fee (#506), compound allocation headroom/target caps and the paper liquid-fee conservation identity (#509), the 4-part PnL decomposition and B1 equity-conserving rebalance (#511), and deterministic Token-2022 dangerous-extension rejection soundness (#514) — plus `prism-kernels` CLI probes and differential TS↔Lean parity vectors in `bench/lean-parity.test.ts`.
