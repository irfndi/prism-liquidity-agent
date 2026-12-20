---
"prism-liquidity-agent": patch
---

Phase 1A god-file modularization: extract the helper and execution prefix above
`program` in `engine/program.ts` into focused `engine/cycle/*` modules
(System One runtime, proposal dispatch, paper economics/execution, position
reconcile, live entry/exit/rebalance dispatch, pool-state hydration and shared
policy/context helpers) while keeping `AllServices` and `buildLayer` in
`engine/program.ts`. Replace the remaining raw `try/catch` parsing boundaries
with the shared safe JSON/Effect helpers, shrink the unused-export baseline, and
tighten the `engine/program.ts` file-size ratchet from 25,990 to its measured
17,862 lines. Move-only for behavior; no decision or accounting changes.
