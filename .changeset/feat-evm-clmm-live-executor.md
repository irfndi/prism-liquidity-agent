---
"prism-liquidity-agent": minor
---

Add the viem-signed Base (Uniswap V3) / BSC (PancakeSwap V3) CLMM live micro-canary executor and the read-only `prism evm status|dry-run` CLI. `loadEvmLocalAccount` turns the existing 0600 EVM keystore (or `EVM_PRIVATE_KEY`) into a local `viem/accounts` signer without ever exposing the key; `createViemEvmExecutionPort` implements the Wave 9A guardrail contracts (guarded `eth_call` pre-flight, `eth_estimateGas`, sequential nonce reads, local `eth_sendRawTransaction`) plus the ERC-20 / CLMM reads; `dryRunMicroCanaryOpen`, `openMicroCanaryPosition` and `closeMicroCanaryPosition` wrap every transaction in the exact-approve planner, the $20 / 1-slot caps and the exit-sovereign close, with a single-sided quote band (`tickUpper < currentTick` / `tickLower > currentTick`) so the canary never swaps on entry.
