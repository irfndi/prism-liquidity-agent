---
"prism-liquidity-agent": patch
---

Chunk every adapter `getMultipleAccounts` read at 10 accounts per request so restricted public fallback RPCs (which reject wider batches with `-32602` / "A maximum of 10 accounts is allowed") stop failing and triggering 429 failover loops. Results keep the same order, per-key nulls, context staleness, and error propagation; restricted and unrestricted RPCs see identical values.
