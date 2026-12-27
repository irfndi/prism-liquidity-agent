---
"prism-liquidity-agent": patch
---

Wire the opt-in Blood kernel worker into the cycle's `[ta-gate]` ENTER damper (`evaluateTaEnterBlocked`). With `PRISM_BLOOD_KERNEL_WORKER` unset the existing TypeScript predicate runs unchanged; with the flag enabled the persistent `prism-blood-kernels serve` worker evaluates the `exit-ta-guards` `ta_enter_blocked` kernel and falls back to TypeScript on any worker error or timeout. No TypeScript math is deleted.
