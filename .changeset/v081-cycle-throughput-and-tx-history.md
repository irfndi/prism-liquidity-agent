---
"prism-liquidity-agent": patch
---

Cap autonomous-candidate route probes per cycle, cache negative route results with a bounded TTL, and rotate deferred probes fairly so unroutable mints no longer serialize through Jupiter and starve live scan cycles. Pin tx-history `getTransaction` to the winning RPC leg with soft demotion for retention-shallow null legs, page signatures forward from the watermark with `until`, skip permanently pruned transactions and bounded unresolved pools instead of wedging the watermark forever, and hydrate the last sweep timestamp from persisted metadata on startup.
