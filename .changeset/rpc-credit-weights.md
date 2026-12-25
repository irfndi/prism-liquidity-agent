---
"prism-liquidity-agent": minor
---

Add observation-only RPC credit-weight telemetry (`#609`)

The wire meter now estimates provider credits per logical Solana JSON-RPC call
using a deterministic table in `engine/rpc-credit-weight.ts`: standard methods
are 1 credit, `getProgramAccounts` is 10, `getProgramAccountsV2` is 1 credit per
page, Helius DAS methods are 10, and unknown methods fall back to 1. JSON-RPC
batches sum credits per logical item while still counting as one physical HTTP
request. `WireMethodStats.credits` exposes the estimate per host/method row,
`WireBytesSnapshot.wireCredits` carries the external window total, and the
`Scan cycle complete` line logs `wireCredits` alongside `wireBytes` and
`wireRequests`. Weights are observational only: no budget enforcement, pacing
change, or request shedding.
