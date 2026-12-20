---
"prism-liquidity-agent": patch
---

Fix the wire meter's blindness to JSON-RPC batch arrays (#608): batch bodies (e.g. web3 `_rpcBatchRequest` via the Connection's injected metered fetch) are now keyed physically once under `host|POST|rpc:batch(len=N)` with full bytes counted once in totals/byHost/byKey (those counts stay HTTP-request counts, so batching wins remain provable as HTTP reductions), while logical per-item calls are counted and byte-attributed per method in byRpcMethod with shares apportioned by per-item serialized size (response streams are still drained chunk-wise, never buffered). Hosts and RPC methods are normalized (lowercased host bucket, trimmed method), the bounded-prefix path extracts all visible batch methods, and malformed/empty batches stay visible in the batch bucket. Non-batch accounting is unchanged.
