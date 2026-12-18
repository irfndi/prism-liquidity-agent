---
"prism-liquidity-agent": patch
---

Add the typed, versioned venue protocol capabilities registry (`engine/venues/registry.ts`) with a fail-closed live-execution guard (only Meteora DLMM is live-enabled; Raydium CLMM, Orca Whirlpool, and Meteora DAMM v2 are paper-only by construction, with `RAYDIUM_LIVE_ENABLED` forced off at config validation), and extract the duplicated CLMM paper simulation math into the shared `engine/venues/clmm-paper-kernel.ts` used by the Raydium CLMM and Orca Whirlpool lanes.
