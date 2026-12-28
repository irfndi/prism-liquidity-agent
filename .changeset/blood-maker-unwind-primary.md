---
"prism-liquidity-agent": patch
---

Blood: flip the maker-unwind policy to the Blood `maker-unwind` kernel as the primary and only computation, deleting the duplicated `evaluateMakerUnwind` / `makerUnwindGasCostBps` TypeScript oracle and its fallback paths. Remaining callers (exit/rebalance wiring, DLMM Pro limit-order planner, offline A/B benchmark) dispatch through the persistent worker; the wrapper fails safe to `force-taker-exit invalid-input` when the Blood binary is missing, the worker fails, or the response is malformed, so no unwind is synthesized from a missing verdict. The committed fixtures, parity script and Lean twin tests remain the frozen oracle; USD→micro-USD quantization and tick-band geometry stay TypeScript.
