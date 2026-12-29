---
"prism-liquidity-agent": patch
---

Allow the exact wallet-derived Pump.fun/PumpSwap `user_volume_accumulator` PDA in inner SystemProgram `createAccount` verification (owner must equal the pump program, lamports bounded) and credit verified wallet-paid rent outlays in `verifySimulatedSwapDeltas`, so Pump.fun AMM exits no longer fail swap simulation.
