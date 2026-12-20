---
"prism-liquidity-agent": patch
---

Harden the paper-only Meteora DLMM Pro lane from PR #537 review findings (Part of #521): correct migration ordering, guard exponential fee-floor math against hangs, constrain in-flight refresh writes with reset generations, validate activation timestamps and pre-activation fee horizons, evaluate scheduled fees at `nowMs`, load `DLMM_PRO_API_URL` through canonical config, and add DLMM Pro TLA+ fixed/buggy models plus Lean kernels/laws and parity coverage.
