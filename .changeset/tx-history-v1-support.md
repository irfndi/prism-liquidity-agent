---
"prism-liquidity-agent": patch
---

Support Solana v1 transactions in tx-history and adapter meta reads

Every `getTransaction` call site (tx-history keyless sweep, landing monitor, confirmed swap output/fee reads) now shares `MAX_SUPPORTED_TRANSACTION_VERSION = 1`, so v1 transactions decode instead of failing with JSON-RPC `-32015`. The tx-history RPC pool also classifies `-32015` as a non-transient capability error: it rotates once across untried endpoints without parking them or retrying the full 4-round budget, while all other `-32099..-32000` server errors remain transient.
