---
"prism-liquidity-agent": patch
---

Blood: flip the settlement sale-impact guard to the Blood `shortfall` family `settlement_shortfall_blocks` kernel as the primary computation and delete the duplicated TypeScript `settlementShortfallBlocks` predicate. The guard fails closed (blocks the quoted sale, stepping the settlement down the dyadic probe ladder) when the Blood binary is missing, the worker crashes or times out, or the response is malformed or out of the kernel's u64 domain. Quote probing, dyadic chunking, job persistence and settlement submission stay in TypeScript; the committed fixture expectations and the parity script remain the frozen oracle.
