---
"prism-liquidity-agent": patch
---

Config surface diet phase 3: state the direct-env-read contract for the six env-only keys that have no layered `AppConfig` value (`BASE_RPC_URL`, `BSC_RPC_URL`, `EVM_PRIVATE_KEY`, `PRISM_CONFIG_DIR`, `PRISM_DATA_DIR`, `PRISM_VEC0_PATH`) in `DIRECT_ENV_READ_CONFIG_KEYS`, document them honestly as `process.env` reads, gate that claim in `docs:audit`, and lock it with contract tests. No key is retired or deleted, no shipped profile changes, and no runtime behaviour changes.
