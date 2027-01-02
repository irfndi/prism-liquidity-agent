---
"prism-liquidity-agent": patch
---

Rescale the Blood `fee-il` decision model from nano-USD to integer micro-USD (the F8 `engine/fixed-usd.ts` contract), removing the ~$9.007M numeric-grid cutoff that silently dropped fee/IL EXIT protection for deeper pools. Fees/TVL now stay inside the exact JSON-safe integer grid up to $9,007,199,254.74, so pools through $1B+ TVL keep the capital-protection EXIT and the ENTER/candidate gates. A model still outside the grid is a deterministic domain rejection: the EXIT fires (never silently degrade an open position to "no exit") while the ENTER floor and candidate leg fail closed, every rejection increments the new per-family `domainRejections` soak counter (`/v1/capabilities` → `bloodKernel.families`) and logs an explicit warning. Adds cutoff parity fixtures/tests on both sides of $9.007M plus $50M/$500M/$1B, a kernel-level deep-pool domain pin, and the replay Blood dispatch uses the same domain policy.
