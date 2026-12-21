---
"prism-liquidity-agent": patch
---

Reduce CLI/backtest cold-start import cost by validating Solana public keys with `bs58` instead of importing `@solana/web3.js` in config, DB-config, revenue-config and profile paths; add a cold-start probe to `bun run perf`.
