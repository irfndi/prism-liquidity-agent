---
"prism-liquidity-agent": patch
---

Fix orphan settlement revival persistence: revive signature-less terminal settlement jobs with an atomic terminal-only guarded UPDATE (`reviveTerminalSettlementJob`) instead of `INSERT OR IGNORE`, honor the actual boolean write result in `persistSweptSettlementJobs` (no more masked `Effect.as(true)`), and deduplicate revived jobs by id in the cycle's in-memory settlement list. Terminal rows that are signed, already credited, or concurrently left terminal are never overwritten.
