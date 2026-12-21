---
"prism-liquidity-agent": patch
---

Fail closed when an applied proposal's consumption cannot be made durable: `finalizeAppliedProposal` previously only logged "a replay is possible" and returned normally when the delete, reject and consumed-marker writes all failed, leaving the approved row to read as not-consumed next cycle and potentially dispatching a second ENTER/REBALANCE. Consumption failures now fail the finalizer effect; call sites record the proposal in a runtime blocked set, resolvers retry consumption instead of ever re-dispatching a blocked proposal, and the `ProposalConsumption` TLA+ model covers marker-write failure with the fixed config passing at `MarkerWriteCanFail=TRUE` while the ignored-failure control still fails.
