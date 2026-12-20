---
"prism-liquidity-agent": patch
---

Short-circuit batch RPC prefetch fallbacks when circuits are open, treat provider account-count batch-limit rejections as endpoint capability errors instead of quarantining the endpoint, and allow benign Token-2022 `MetadataPointer` and `TokenMetadata` extensions while keeping unknown/dangerous extensions fail-closed.
