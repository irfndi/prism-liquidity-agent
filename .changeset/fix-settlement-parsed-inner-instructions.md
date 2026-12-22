---
"prism-liquidity-agent": patch
---

Fix Jupiter swap simulation verification for real RPC parsed inner instructions: map System `createAccount`'s `newAccount` field, and accept Token/Token-2022 `getAccountDataSize` and `initializeImmutableOwner` ATA-setup instructions. Settlement and fee-accumulation swaps no longer fail closed on legitimate Jupiter ATA creation, stranding wallet tokens.
