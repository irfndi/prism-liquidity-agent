---
"prism-liquidity-agent": patch
---

Wire the integer-exact entry/screening/sizing Blood kernel families
(`volume-auth`, `bin-utilization`, `market-gate`, `downtrend-guard`,
`entry-band`, `runner-guard` provenance, `sol-bid` research lane, and
`ticket-sizing`) into the scan/decision cycle through one batched NDJSON worker
round-trip per stage, behind the default-off `PRISM_BLOOD_KERNEL_WORKER` and
`PRISM_BLOOD_KERNEL_SHADOW` flags, failing open to the TypeScript oracles.
