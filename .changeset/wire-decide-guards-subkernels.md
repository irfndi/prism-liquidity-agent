---
"prism-liquidity-agent": patch
---

Wire the remaining Blood `decide-guards` subkernels into their live call sites: fee-il hold-bias suppression, trailing-stop confirm, and the hot-window exit code now dispatch Blood primary with fail-safe fallback, while the float-projection and replay-only guards stay in TypeScript with documented reasons.
