---
"prism-liquidity-agent": patch
---

Address CodeRabbit review findings on the clawpatch audit hardening: recover a confirmed settlement parent when its chunk remainder child is already durable instead of terminalizing it at expiry, reject lock PIDs outside the signed 32-bit range, guard the rent backfill SOL-column clear on pre-v33 databases, keep unresolved fee conversions in PnL reconciliation activity counts, retain rpc-pool inner groups with non-integer parent indices, and strengthen the orphan-sweep deferral test with a job-creating control case.
