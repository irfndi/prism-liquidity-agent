---
"prism-liquidity-agent": minor
---

Add the autonomous Base/BSC EVM micro-canary lane (default **off**): `EVM_LIVE_POOLS` allowlist, scan cadence, hold/cooldown timeboxes, daily entry/gas/loss caps, exit-loss and range-drop config, an isolated `evm_canary_trades` ledger writer, a pure CLMM position valuation, a single-transaction-per-tick lane fiber with crash-safe pending-mint recovery and EXIT sovereignty (age, measured loss, two-tick below-range, external vanish), and the read-only `prism evm lane status [--json]` readiness surface. All transactions keep the existing $20 / 1-slot / gas guardrails; with `EVM_LIVE_ENABLED=false` (default), no pools, no signer/RPC, or no `EVM_LIVE_NATIVE_PRICE_USD`, the lane logs an actionable idle reason and sends nothing.
