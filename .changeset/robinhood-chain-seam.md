---
"prism-liquidity-agent": minor
---

Add the read-only Robinhood Chain EVM chain seam: a `ChainContext` + read-only EVM JSON-RPC context (chain-id guard, latest block `baseFeePerGas`, `eth_call`), the `robinhood-evm` capability-only venue descriptor, and a read-only CLMM pool adapter that normalizes pool reads into `VenuePoolSnapshot` and `PoolFacts` with metrics the chain does not expose explicitly null (fail-closed gates). No signing, transaction construction, submission, or ledger writes.
