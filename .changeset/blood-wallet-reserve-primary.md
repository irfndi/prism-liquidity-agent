---
"prism-liquidity-agent": patch
---

Blood: flip the `wallet-reserve` integer decision math (portfolio drawdown, per-pool allocation cap/headroom, per-pool allocation gate, SOL entry lamport estimate, proposal sizing caps) to the Blood kernel as the primary computation regardless of the worker/shadow flags, delete the mirrored TypeScript helpers from `risk-service` and `entry-sol-budget`, migrate every live caller, and fail closed per gate when the kernel is unavailable. Fixtures, parity scripts, replay oracle copy, docs and tests remain.
