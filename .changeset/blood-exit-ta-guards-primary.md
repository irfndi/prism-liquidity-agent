---
"prism-liquidity-agent": minor
---

Wire the remaining 21 `exit-ta-guards` Blood subkernels (TA exhaustion vote/P&L/maturity, loss-magnitude, dust and capital EXIT precedence) as Blood primary via `engine/blood-exit-ta-guard-kernels.ts`, retiring the production TypeScript twins to frozen replay/oracle modules with documented per-gate failure policies. `exit_order` remains the documented pure precedence spec.
