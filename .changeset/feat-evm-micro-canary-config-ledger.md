---
"prism-liquidity-agent": minor
---

Add the opt-in EVM micro-canary live config surface (`EVM_LIVE_ENABLED`, `EVM_LIVE_CHAIN`, `EVM_LIVE_MAX_SIZE_USD`, `EVM_LIVE_MAX_OPEN_POSITIONS`, `EVM_LIVE_MAX_GAS_USD`, `EVM_SHADOW_PAPER_ENABLED`), hard-clamped at config load and DB config set to the guardrail module's $20 ticket / 1 open-position / 5 USD gas ceilings. Add the isolated `evm_canary_trades` ledger (migration v67, never touches the Solana `positions` ledger) and the read-only `prism forensics --evm-shadow [--chain base|bsc]` live-vs-paper drift report, which returns an empty `tablePresent: false` report on pre-v67 databases and never fabricates a zero for unmeasured legs.
