---
"prism-liquidity-agent": patch
---

Fix four engine config edge cases: config history `limit: 0` returns an empty list, `resolveConfigKeySource` reports a shadowed preset when prism.toml also sets the key, a blank `AUTONOMOUS_TOKEN_MODE` falls back to `off`, and `resolvePrimaryRpcUrl` reads the layered RPC value instead of `process.env`.
