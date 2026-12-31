---
"prism-liquidity-agent": minor
---

Add local, non-custodial EVM wallet support and Base/BSC chain contexts. `viem` is bundled into the release artifacts; `prism wallet generate|show --chain evm` writes and reads a `0600` `evm-wallet.json` keystore in the profile config dir (env `EVM_PRIVATE_KEY` takes precedence, invalid values fail closed, and the private key is never printed, returned, or cloud-synced). Base (EIP-155 8453, USDC settlement/WETH) and BSC (EIP-155 56, USDT settlement/WBNB) descriptors plus a read-only JSON-RPC context verify `eth_chainId`; `prism wallet show --chain evm --check-rpc` reports `BASE_RPC_URL`/`BSC_RPC_URL` health with URLs redacted. Registers all three env-only keys in the config registry (secret/URL classified) and documents them in `.env.example`.
