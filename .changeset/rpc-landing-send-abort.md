---
"prism-liquidity-agent": patch
---

Fix landing-monitor sends and RPC timeout aborts (#621, #623): `TxLandingSendOptions` now ride through the landing ports into the adapter sends, pinning `maxRetries: 0` at web3 and disabling the pool backoff retry for landing sends, with deterministic refusals classified as `TxSendRefusedError` on both the dedicated and read-pool seams (including when no dedicated send pool is configured) so refused bytes never fail over to the read pool. Per-attempt RPC connections bind their fetch to the attempt's `AbortSignal`, so a `withRpcTimeout` interruption now actually aborts the in-flight (and subsequent sequential) fetches through the metered fetch instead of abandoning them.
