---
"prism-liquidity-agent": patch
---

Close two settlement fail-open paths: a failed `settlement_overdue` pause persist no longer lets the cycle's DB re-read overwrite the in-memory safety latch (the pause stays armed, blocks ENTER fail-closed, and the write is retried each cycle until it lands), and settlement jobs now take an atomic SQLite claim/lease (migration v50 `claim_owner`/`claim_expires_at`) before quote/submit with a pre-submit fencing revalidation and fenced release — a rival worker loading the same due row skips it untouched, a crashed worker's lease expires for steal-recovery, and a claim lost mid-quote aborts before broadcast instead of double-selling.
