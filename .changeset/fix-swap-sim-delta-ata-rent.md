---
"prism-liquidity-agent": patch
---

fix(swap): allow the wallet-derived Pump.fun / PumpSwap `user_volume_accumulator` PDA in simulated swap inner instructions (canonical PDA derivation, matching owner, and `space === 137` when present, including `CreateAccountWithSeed`) and credit its still-open wallet-bound rent alongside wallet-owned ATAs. Hardens the rent credit on top of #1247 with a nominal `VerifiedSwapRentCredit` proof, a unified aggregate bound enforced by producer and consumer, closed-account and post-balance double guards, and `SOL -> Token` plus `Token -> SOL` credit handling.

Fixes #1241
