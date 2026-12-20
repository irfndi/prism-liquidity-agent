---
"prism-liquidity-agent": patch
---

Phase 3 god-file modularization: extract the live per-pool `evaluatePool` scan
kernel and cycle orchestration helpers out of `engine/program.ts` into focused
`engine/cycle/*` modules (cycle state/startup, scan universe, idle redeploy,
pool screening/valuation/exit/rebalance/entry lanes, decision tail, fee claims
and post-cycle maintenance). Add a live-vs-replay parity harness over synthetic
scenarios (`bench/live-vs-replay-parity.test.ts`). `engine/program.ts` drops to
a thin composition root and its file-size ratchet entry is deleted. Move-only
for behavior; no decision or accounting changes.
