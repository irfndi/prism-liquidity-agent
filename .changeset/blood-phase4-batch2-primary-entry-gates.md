---
"prism-liquidity-agent": patch
---

Blood: make the `volume-auth` and `bin-utilization` kernels the primary computation (dispatched regardless of the opt-in worker/shadow flags) across the pre-filter, candidate gate, screener lane and live volume-authenticity exit; retire the duplicated TypeScript predicates with fail-closed gate policy and a fail-safe exit policy when the worker/binary is unavailable; keep the committed fixtures, parity script and tests as the frozen oracle.
