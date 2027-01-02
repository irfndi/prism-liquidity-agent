---
"prism-liquidity-agent": patch
---

Config surface diet phase 4: retire the six deprecated config aliases — `MARKET_SCAN_MIN_TOKEN_MCAP_USD`, `VOLATILITY_EXIT_STDDEV`, `OOR_GRACE_PERIOD_CYCLES`, `OOR_RECOVERY_LOOKBACK_CYCLES`, `TRAILING_STOP_CONFIRM_CYCLES`, `MARKET_SCAN_RUNNER_CONFIRM_CYCLES` — into `RETIRED_CONFIG_KEYS`, delete their read sites (including the duplicate raw-env MCAP read in `engine/market-gate.ts`), the deprecated-key warning path, the three legacy DB-sidecar specs, the legacy cycle-resolution branch, and the `volatilityExitStddev` `AppConfig` field. Effective cycle windows are duration-only (`*_MS`) and the volatility gate is price-bps only. Old profiles/env pins still load safely and are diagnosed as retired; no shipped profile changes. The live `prism-new` pins (`VOLATILITY_EXIT_STDDEV=8`, `MARKET_SCAN_RUNNER_CONFIRM_CYCLES=2` at a 300s cadence) need the documented `*_MS` / bps migration to preserve behaviour exactly. See `docs/config-surface-diet.md`.
