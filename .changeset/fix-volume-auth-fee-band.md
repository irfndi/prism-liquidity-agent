---
"prism-liquidity-agent": patch
---

fix(strategy): respect configured base+dynamic fee rates in volume-authenticity band

`checkVolumeAuthenticity` previously applied a hardcoded 2% fee/volume upper band to measured Data API fees, which penalized legitimate high-fee pools (binStep-100 base fee 2% plus dynamic fee) by 0.2 down to exactly 0.80 and silently failed the strict `volumeAuth > 0.8` ENTER candidate gate (e.g. SOLC/SOL with fee/IL 15.16). The measured fee-rate band is now basis-point quantized and its ceiling is `max(2%, baseFeeRate + dynamicFeePct + 1pp headroom)` when the pool carries fee metadata, falling back to 2% otherwise; true outliers still take the penalty. Adds TS/Rust tests, Lean kernels + laws + parity vectors for the band/ceiling, and updates the AGENTS provenance note.
