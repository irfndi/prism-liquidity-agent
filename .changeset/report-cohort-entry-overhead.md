---
"prism-liquidity-agent": patch
---

Report: add an `avgEntryOverheadUsd` column to the range-width and ticket-size cohort blocks, so the per-bucket fixed-cost drag that issue #590 is calibrating is visible in `prism report` instead of only in the raw ledger. The average is taken over closes that recorded a measured overhead; a bucket with none reports null rather than a fabricated zero. Purely additive to the JSON envelope and the text report.
