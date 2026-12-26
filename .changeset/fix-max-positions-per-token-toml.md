---
"prism-liquidity-agent": patch
---

Fix `MAX_POSITIONS_PER_TOKEN` being misclassified as a credential. The `_TOKEN` suffix in its name is a Solana token/mint (a risk-tuning noun), not an auth token, so the key is now accepted from `config.toml` instead of being ignored as env-only, and `prism config show` displays its value instead of redacting it as `***`. Real credential keys (`GITHUB_TOKEN`, `GH_TOKEN`, `TELEGRAM_BOT_TOKEN`, `API_TOKEN`, `WALLET_PRIVATE_KEY`, ...) stay strictly env-only and redacted.
