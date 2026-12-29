---
"prism-liquidity-agent": patch
---

Credit only verified wallet-owned ATA creation rent (`System::CreateAccount` into a wallet SPL/Token-2022 ATA, bounded by the inner createAccount cap) toward Token->SOL simulation `minimumOutAmountAtomic` in `verifySimulatedSwapDeltas`. The v1 adapter and Jupiter V2 verifiers now verify inner instructions before the balance delta and pass the proven rent outlay, so legitimate multi-hop Token->SOL swaps that initialize one or two recoverable intermediate ATAs no longer false-fail while hostile siphon or under-delivery still fails closed.
