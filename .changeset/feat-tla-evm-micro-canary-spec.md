---
"prism-liquidity-agent": patch
---

test(tla): model the Base/BSC EVM live micro-canary safety contract

Adds the pure-Everystate `EvmMicroCanary` model plus one fixed and six
falsifiable negative-control configs. The model covers the multi-step
canary lifecycle: exact-allowance approvals with the BSC USDT non-zero
reset, `eth_call` preflight before every submit, strictly sequential
nonces (a failed preflight never consumes one), per-ticket and slot caps,
and EXIT sovereignty while the live switch is off, gas is high, or the
slot book is full. Each of the six defect switches is registered as a
`must-fail` control that first-violates exactly its named invariant.
