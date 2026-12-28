---
"prism-liquidity-agent": patch
---

Blood: unify the CLMM paper lane kernels (`native/blood/clmm_paper_kernels.blood`) into one venue-parameterized family shared by Raydium CLMM and Orca Whirlpool, with the `raydium_*` / `orca_*` entry points kept as thin wrappers and parity unchanged (112 fixture rows).
