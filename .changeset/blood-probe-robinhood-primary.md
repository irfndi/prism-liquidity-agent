---
"prism-liquidity-agent": minor
---

Make the `probe` and `robinhood` Blood kernel families primary and add the `robinhood-permissions` descriptor/permission family (Phase 4 batch 21). Settlement and fee-conversion dyadic chunking now dispatch the Blood `probe` kernel with no TypeScript twin (the engine mirror is deleted; frozen fixtures/parity/Lean tests remain). The read-only Robinhood EVM adapter evaluates the Blood descriptor guard before every pool read, and the new `robinhood-permissions` family pins chain-constant descriptor checks and transfer-restriction predicates with golden fixtures and parity. Keys, signing, settlement submission, RPC/TLS/auth and the SQLite ledger stay in TypeScript; all new gates fail closed.
