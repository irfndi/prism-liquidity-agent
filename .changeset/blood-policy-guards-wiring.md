---
"prism-liquidity-agent": patch
---

Wire the already-ported Blood kernel families into the policy / ops / companion guard paths behind `PRISM_BLOOD_KERNEL_WORKER=1` (with `PRISM_BLOOD_KERNEL_SHADOW=1` comparison): policy-guards, companion-guard, wallet-reserve, tx-priority, strategy-guards, systemone, version-policy and token2022 dispatch through the persistent batched worker, keeping the TypeScript computation as fallback and oracle. Non-integer-exact subkernels stay TypeScript (`docs/blood-migration.md`).
