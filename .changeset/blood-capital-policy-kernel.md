---
"prism-liquidity-agent": minor
---

Port the AX-CAP derived capital policy integer kernel (`derive_capital_policy`) into a new Blood `capital-policy` family with generated fixtures and three-way parity (TS integer oracle, Lean `prism-kernels`, Blood). The Blood kernel is wired through the worker/sidecar dispatch and exposed as the kernel-backed entry (`engine/capital-policy-kernels.ts`), consuming it from `engine/capital-policy.ts` on the integer core while the synchronous float path stays byte-identical and the exact `status` / `binding` / `refusalCode` contract is preserved.
