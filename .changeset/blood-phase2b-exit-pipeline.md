---
"prism-liquidity-agent": patch
---

Wire the already-ported Blood kernel families into the exit/risk/cooldown/rebalance pipeline behind `PRISM_BLOOD_KERNEL_WORKER=1` (with `PRISM_BLOOD_KERNEL_SHADOW=1` comparison): tremor-exit, low-yield, risk, cooldown-win, shortfall and maker-unwind dispatch through one batched NDJSON request, keeping the TypeScript computation as fallback and oracle. Exit-impact, ta-profit-floor and rebalance-force stay TypeScript because their production inputs are not integer-exact (`docs/blood-migration.md`).
