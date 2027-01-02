---
"prism-liquidity-agent": patch
---

Config surface diet phase 2: delete the dead `prismVec0Path` `AppConfig` field (the `PRISM_VEC0_PATH` env key stays, read directly by `engine/db.ts`) and emit a loader deprecation warning — still honoring the value unchanged — for `MARKET_SCAN_MIN_TOKEN_MCAP_USD`, `VOLATILITY_EXIT_STDDEV`, and the four legacy `*_CYCLES` cycle duals (the deprecated-key registry), surfaced by `prism doctor`. No key is retired, no shipped profile changes, and no gate behaviour changes.
