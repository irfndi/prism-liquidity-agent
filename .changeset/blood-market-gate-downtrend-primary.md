---
"prism-liquidity-agent": minor
---

Phase 4 batch 5: `market-gate` and `downtrend-guard` are Blood-primary. The market-scan admission compares and the non-major leg guard now mark their batch tasks `primary: true` on the shared `runBloodKernelBatchWithFallback` dispatch, independent of the opt-in worker flag, and the duplicated production TypeScript compares in `engine/market-gate.ts` and `engine/downtrend-entry-guard.ts` are retired (the module keeps only projection and reason formatting). `scan-diag` uses the same primary gate. Worker-absent or missing-decision failure policy is fail-closed: the snapshot admits no pools with `[blood-kernel-unavailable]` rejection reasons instead of falling back to floating point. The frozen parity oracles/fixtures and boundary tests remain.
