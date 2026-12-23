---
"prism-liquidity-agent": patch
---

Resolve compiled inner-instruction program/account indexes against the simulated message's keys (static + address-lookup-table order) so fee-conversion and settlement swaps stop failing closed with "createAccount accounts could not be resolved" / "inner SPL token instruction could not be decoded". Verification stays fail-closed: an index that cannot be resolved is still an empty slot the verifier rejects.
