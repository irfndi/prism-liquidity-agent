---
"prism-liquidity-agent": minor
---

Make the `probe` and `robinhood` Blood kernel families primary and add the `robinhood-permissions` descriptor/permission family (Phase 4 batch 24). Settlement and fee-conversion dyadic chunking now dispatch the Blood `probe` kernel with no TypeScript twin (the engine mirror is deleted; frozen fixtures/parity/Lean tests remain). The read-only Robinhood EVM adapter evaluates the Blood descriptor guard before every pool read, and the new `robinhood-permissions` family pins chain-constant descriptor checks and transfer-restriction predicates with golden fixtures and parity. Keys, signing, settlement submission, RPC/TLS/auth and the SQLite ledger stay in TypeScript; all new gates fail closed.

- **BREAKING:** settlement and fee-conversion dyadic chunking now fail closed when the atomic amount exceeds `Number.MAX_SAFE_INTEGER` (roughly 0.009 tokens at 18 decimals), because the Blood `probe` kernel uses the JSON-safe integer grid. Previously fee conversion attempted the full BigInt amount.
