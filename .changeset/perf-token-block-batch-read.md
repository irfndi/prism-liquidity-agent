---
"prism-liquidity-agent": patch
---

Token-block metadata reads are batched into one `WHERE key IN (...)` query per pool instead of four `getMetadata` point reads.
