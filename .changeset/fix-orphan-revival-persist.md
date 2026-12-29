---
"prism-liquidity-agent": patch
---

Fix orphan settlement revival persistence: revive signature-less terminal settlement jobs with an atomic terminal-only guarded UPDATE (`reviveTerminalSettlementJob`) that also resets `finalized_at`, `realized_pnl_usd`, and the claim lease, honor the actual boolean write result in `persistSweptSettlementJobs` with explicit create/revive plans (no hidden attempts inference), deduplicate revived jobs by id in the cycle's in-memory settlement list, and re-finalize settlement groups that mix an already-finalized sibling with a newly confirmed revived job so recovered sales update position realized PnL. Terminal rows that are signed, already credited, or concurrently left terminal are never overwritten.
