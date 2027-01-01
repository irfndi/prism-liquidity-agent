---
"prism-liquidity-agent": minor
---

Add the read-only EVM micro-canary discovery + paper-shadow surface (default-off, nothing enabled): `prism evm discover` ranks Base/BSC CLMM pools from GeckoTerminal/DexScreener under the lane's allowlist/filter discipline (executor protocol, settlement-quoted leg, measured liquidity/volume floors, canonical `quoteIsToken0` ordering, fee-tier tick spacing) without ever writing `EVM_LIVE_POOLS`; `prism evm paper-shadow` replays the lane's own caps, cooldown and EXIT ladder over real market observations (quoteIsToken0 both ways, exact BigInt position marks, recorded candidate selection, honest null fees when unmeasured). `EVM_LIVE_ENABLED` stays false by default and the live decision table is unchanged.
