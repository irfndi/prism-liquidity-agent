---
"prism-liquidity-agent": minor
---

Add a read-only per-trade entry-overhead breakdown and opt-in cost controls (PRIS-234): model refundable DLMM position/bin-array/ATA rent vs sunk base/priority/prep-swap costs (`engine/overhead-breakdown.ts`, `bun run overhead-breakdown`), allow callers to request single-hop Jupiter routes (`onlyDirectRoutes`) and a lower prep-swap buffer (`prepBufferBps`), and document the $1.29 live overhead decomposition with no live default changes.
