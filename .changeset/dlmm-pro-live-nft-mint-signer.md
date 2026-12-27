---
"prism-liquidity-agent": patch
---

Fix DLMM Pro live opens dropping the ephemeral position-NFT mint signature (`Missing signature for public key [<nftMint>]`). The policy-guarded wallet signer now merges its signature with existing co-signers instead of replacing the signature array, and every ephemeral SDK signer is attached after the guarded wallet signature before the transaction is serialized.
