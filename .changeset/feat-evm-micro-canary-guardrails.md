---
"prism-liquidity-agent": minor
---

Add pure fail-closed EVM live micro-canary execution guardrails (`engine/venues/evm-live-guardrails.ts`): hard $20 / 1-slot caps with an EXIT-sovereign close guard, exact-amount ERC-20 approve planning (zero-reset for USDT-style tokens, no unlimited approvals), a per-chain/owner sequential nonce manager, a pre-flight `eth_call` simulation + gas-cap submit gate, and an honest live-vs-paper shadow drift comparator for the Wave 9B Base/BSC CLMM executor.
