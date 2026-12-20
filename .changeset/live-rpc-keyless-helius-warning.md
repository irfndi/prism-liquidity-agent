---
"prism-liquidity-agent": patch
---

Surface when a present `HELIUS_API_KEY` is shadowed by an explicit keyless public `SOLANA_RPC_URL`: startup config warnings now record the masked public primary and point operators to unset `SOLANA_RPC_URL` to prefer Helius, and `prism doctor` now fails live builds for any keyless public primary (Solana Labs, PublicNode, Pocket), not only the Solana Labs hosts. Also fix the expected-profit rejection audit reason to print the configured minimum net instead of a hardcoded `$0`.
