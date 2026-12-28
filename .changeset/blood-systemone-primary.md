---
"prism-liquidity-agent": minor
---

Make the `systemone` promotion gate (`systemone_cohort_floor` + `systemone_promotion_ready`) Blood primary: `buildSystemOneReportKernel` always dispatches through the persistent Blood worker regardless of the opt-in worker/shadow flags and carries no TypeScript twin. Delete the mirrored System One promotion TypeScript helpers and migrate every caller (`buildSystemOneReport` now takes the kernel decisions as a required argument), with documented per-gate worker-unavailable failure policies (promotion fail-closed `false`, cohort floor conservative unattainable). The committed fixture, parity harness, fixture generator and Lean twins stay as the frozen oracle; float-dependent report arithmetic, observed-label ratios, API gate/rate-limit/budget state and SQLite persistence remain TypeScript.
